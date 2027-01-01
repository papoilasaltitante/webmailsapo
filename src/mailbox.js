'use strict';
const { readable } = require('./subject');
// Estado da app: pastas, listas e mensagens, sincronizados com o webmail.
const { EventEmitter } = require('node:events');
const { SapoError, FOLDER } = require('./sapo-client');
const { snippet } = require('./excerpt');
const { checkFiles, mimeType, withQuote } = require('./compose');
const { Search, PAGE: SEARCH_PAGE, identity } = require('./search');

const PAGE = 50;
const PREFETCH = 30;         // mensagens lidas em segundo plano, por pasta
const PREFETCH_DELAY = 700;  // ms entre mensagens, para não sobrecarregar o SAPO
const FAR = 1000;            // até onde procurar uma mensagem que não está na lista carregada
const REMEMBER = 100;        // mensagens abertas ou acabadas de chegar de que se guarda a identidade
const MAX_UNDO = 20;
const STALE_FOR_ACTIONS = 2 * 60 * 1000;
const KEEP_ALIVE_AFTER = 60 * 1000;

const MAIN_FOLDERS = [
  { id: FOLDER.inbox, name: 'Caixa de Entrada', kind: 'inbox' },
  { id: FOLDER.drafts, name: 'Rascunhos', kind: 'drafts' },
  { id: FOLDER.sent, name: 'Enviados', kind: 'sent' },
  { id: FOLDER.spam, name: 'Spam', kind: 'spam' },
  { id: FOLDER.trash, name: 'Lixo', kind: 'trash' },
];

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Eventos: 'change' (há estado novo), 'new-mail' (mensagens), 'auth' (é preciso iniciar sessão),
 * 'online' (a ligação voltou).
 */
class Mailbox extends EventEmitter {
  constructor(client, cache = {}, { prefetchDelay = PREFETCH_DELAY, bodies = new Map(), confirmWaits = [1000, 4000] } = {}) {
    super();
    this.client = client;
    this.bodies = bodies;                  // "pasta/id" -> corpo completo (get/set/has/delete)
    this.prefetchDelay = prefetchDelay;
    this.confirmWaits = confirmWaits;      // esperas (ms) antes de procurar nos Enviados
    this.account = cache.account || null;
    this.folders = cache.folders || MAIN_FOLDERS;
    this.unread = cache.unread || {};
    this.lists = cache.lists || {};
    this.snippets = cache.snippets || {};  // "pasta/id" -> excerto para a lista
    this.lastSeen = cache.lastSeen || 0;   // maior id já visto na Caixa de Entrada
    this.peek = cache.peek || 'unknown';   // 'ok' | 'broken' | 'unknown'
    this.status = 'connecting';            // connecting | ok | login | offline | error
    this.error = null;
    this.lastSync = null;
    this.orders = cache.orders || {};      // folderId -> 'desc' | 'asc'
    this.kept = {};                        // folderId -> { desc: ids, asc: ids } a manter guardados
    this.search = null;                    // pesquisa em curso (ver search.js)
    this.webmailWindows = 0;               // janelas do webmail abertas, que partilham a sessão
    this.opened = new Map();               // "pasta/id" -> mensagem aberta, mesmo fora da lista carregada
    this.returned = new Set();             // identidades repostas na Caixa de Entrada: não são correio novo
    this.moves = [];                       // o que se pode anular, a última no fim: { from, to, messages }
    this.acting = Promise.resolve();       // ações em curso; anular espera por elas
    this.previews = null;                  // linhas à vista ainda sem pré-visualização: { folder, ids }
    this.verified = {};                    // folderId -> hora da última lista vinda do servidor
    this.chain = Promise.resolve();
    this.urgent = 0;
    this.prefetchRun = 0;
  }

  snapshot() {
    return {
      status: this.status, error: this.error, lastSync: this.lastSync, account: this.account,
      folders: this.folders, unread: this.unread, lists: this.lists, snippets: this.snippets,
      orders: this.orders, search: this.search?.snapshot() || null,
    };
  }

  toCache() {
    const { account, folders, unread, lists, snippets, lastSeen, peek, orders } = this;
    return { account, folders, unread, lists, snippets, lastSeen, peek, orders };
  }

  // Os pedidos vão um a um. Os do utilizador passam à frente da leitura em segundo plano.
  #run(fn) {
    this.urgent++;
    const p = this.chain.then(fn).then((result) => {
      // Se um pedido resultou, a ligação voltou: o aviso não pode ficar à espera da próxima verificação.
      if (this.status === 'offline' && (result === true || result?.ok)) {
        this.#setStatus('ok');
        this.emit('online');
      }
      return result;
    }).finally(() => { this.urgent--; });
    this.chain = p.catch(() => {});
    return p;
  }

  #setStatus(status, error = null) {
    this.status = status;
    this.error = error;
    this.emit('change');
  }

  #handle(err) {
    if (err instanceof SapoError && err.code === 'auth') {
      this.#setStatus('login');
      this.emit('auth');
    } else if (err instanceof SapoError && err.code === 'network') {
      this.#setStatus('offline', err.message);
    } else {
      this.#setStatus('error', err.message);
    }
  }

  /** Sincronização periódica: mantém a sessão, atualiza a Caixa de Entrada e a pasta aberta. */
  async sync(openFolder = FOLDER.inbox) {
    return this.#run(async () => {
      try {
        if (this.client.token) await this.client.keepAlive();
        else await this.client.connect();
        this.#setAccount(); // a ligação pode ter sido feita pela janela de login
        await this.#loadFolders();
        await this.#loadList(FOLDER.inbox);
        if (openFolder !== FOLDER.inbox) await this.#loadList(openFolder);
        this.lastSync = Date.now();
        this.#setStatus('ok');
        this.prefetch(openFolder);
        return true;
      } catch (err) {
        this.#handle(err);
        return false;
      }
    });
  }

  /** Impede que a sessão expire entre sincronizações, quando o intervalo escolhido é longo. */
  async keepAlive() {
    if (this.status !== 'ok' || !this.client.token || Date.now() - this.lastSync < KEEP_ALIVE_AFTER) return;
    await this.#run(() => this.client.keepAlive().catch((err) => this.#handle(err)));
  }

  async openFolder(folderId, { more = false } = {}) {
    if (this.search && this.search.folder !== folderId) this.search = null;
    return this.#run(async () => {
      try {
        const current = this.lists[folderId];
        const slice = (current?.slice || PAGE) + (more ? PAGE : 0);
        await this.#loadList(folderId, slice);
        this.lastSync = Date.now();
        this.#setStatus('ok');
        this.prefetch(folderId);
        return true;
      } catch (err) {
        this.#handle(err);
        return false;
      }
    });
  }

  async #loadFolders() {
    const { folders, unread } = await this.client.folders();
    const mainIds = new Set(MAIN_FOLDERS.map((f) => f.id));
    const custom = folders.filter((f) => f.id && f.name && !mainIds.has(f.id));
    this.folders = [...MAIN_FOLDERS, ...custom.map((f) => ({ ...f, kind: 'custom' }))];
    Object.assign(this.unread, unread);
  }

  /** Ordena a pasta por data: 'desc' (mais recentes primeiro) ou 'asc' (mais antigas primeiro). */
  async setOrder(folderId, order) {
    const previous = this.orders[folderId];
    const wanted = order === 'asc' ? 'asc' : 'desc';
    return this.#run(async () => {
      this.orders[folderId] = wanted;
      try {
        await this.#loadList(folderId, PAGE);
        if (this.search?.folder === folderId) {
          this.search.order = wanted;
          await this.search.load(this.lists[folderId].messages);
          this.emit('change');
        }
        return { ok: true };
      } catch (err) {
        this.orders[folderId] = previous;
        return this.#fail(err);
      }
    });
  }

  async #loadList(folderId, slice = this.lists[folderId]?.slice || PAGE) {
    const order = this.orders[folderId] || 'desc';
    // Com as mais antigas primeiro, as novas não vêm na lista: procuram-se à parte.
    if (folderId === FOLDER.inbox && order === 'asc') {
      this.#detectNew((await this.client.list(folderId, { count: 20 })).messages);
    }
    const { messages, total, unread } = await this.client.list(folderId, { count: slice, order });
    this.lists[folderId] = { messages, total, slice };
    this.verified[folderId] = Date.now();
    Object.assign(this.unread, unread);
    (this.kept[folderId] ||= {})[order] = messages.map((m) => m.id);
    this.#dropOld(folderId);
    if (folderId === FOLDER.inbox && order === 'desc') this.#detectNew(messages);
    this.emit('change');
  }

  #detectNew(messages) {
    const newest = Math.max(0, ...messages.map((m) => Number(m.id)));
    if (this.lastSeen) {
      const fresh = messages.filter((m) => Number(m.id) > this.lastSeen && m.unread && !this.returned.has(identity(m)));
      for (const m of fresh) this.#remember(FOLDER.inbox, m);
      if (fresh.length) this.emit('new-mail', fresh);
    }
    this.lastSeen = Math.max(newest, this.lastSeen);
  }

  #remember(folderId, m) {
    this.opened.set(`${folderId}/${m.id}`, m);
    if (this.opened.size > REMEMBER) this.opened.delete(this.opened.keys().next().value);
  }

  /**
   * A mensagem, esteja ou não na lista carregada, sempre com o id que se pediu: dentro de um
   * resultado de pesquisa, `m.id` é a posição nessa pesquisa e noutro sítio seria outra mensagem.
   */
  known(folderId, id) {
    const item = this.#searchItem(folderId, id);
    return this.#find(folderId, id) || (item && { ...item.m, id: item.id }) || this.opened.get(`${folderId}/${id}`);
  }

  /** O que saiu da pasta no webmail deixa também de ficar guardado no Mac. */
  #dropOld(folderId) {
    const keep = new Set(Object.values(this.kept[folderId]).flat().map((id) => `${folderId}/${id}`));
    for (const key of Object.keys(this.snippets)) {
      if (key.startsWith(`${folderId}/`) && !keep.has(key)) {
        delete this.snippets[key];
        this.bodies.delete(key);
      }
    }
  }

  async #loadBody(folderId, id, { fresh = false } = {}) {
    const key = `${folderId}/${id}`;
    const cached = !fresh && this.#cachedBody(key);
    if (cached) return cached;
    const body = await this.client.message(folderId, id);
    this.bodies.set(key, body);
    this.snippets[key] = snippet(body.html, body.parts);
    this.emit('change');
    return body;
  }

  /** A versão 1.0 guardava só o número de anexos; essas mensagens têm de ser lidas outra vez. */
  #cachedBody(key) {
    const body = this.bodies.get(key);
    return body && (Array.isArray(body.attachments) || !body.attachments) ? { ...body, attachments: body.attachments || [] } : null;
  }

  /** Corpo completo da mensagem e nomes dos anexos. Não a marca como lida. */
  async body(folderId, id, { fresh = false } = {}) {
    const item = this.#searchItem(folderId, id);
    const listed = this.#find(folderId, id);
    if (listed) this.#remember(folderId, listed);
    const cached = !fresh && (Search.isTemporary(id) ? item?.body : this.#cachedBody(`${folderId}/${id}`));
    if (cached) return { ok: true, body: cached };
    return this.#run(async () => {
      try {
        if (!Search.isTemporary(id)) return { ok: true, body: await this.#loadBody(folderId, id, { fresh }) };
        if (!item) throw new SapoError('server', 'Repita a pesquisa para abrir esta mensagem.');
        const [[view, [rid]]] = await this.#targets([item]);
        item.body = await this.client.message(view, rid);
        return { ok: true, body: item.body };
      } catch (err) {
        return this.#fail(err);
      }
    });
  }

  /**
   * Vai buscar as imagens embutidas, uma a uma para não prender os outros pedidos, e guarda-as com
   * a mensagem. Devolve { endereço: data: }; as que faltarem não vêm.
   */
  async images(folderId, id, urls) {
    const images = {};
    for (const url of urls) {
      const res = await this.#run(async () => {
        try { return { ok: true, data: await this.client.embedded(url) }; } catch (err) { return this.#fail(err); }
      });
      if (!res.ok) return { ...res, images };
      if (res.data) images[url] = res.data;
    }
    const key = `${folderId}/${id}`;
    const body = Search.isTemporary(id) ? this.#searchItem(folderId, id)?.body : this.bodies.get(key);
    if (body && Object.keys(images).length) {
      body.images = { ...body.images, ...images };
      if (!Search.isTemporary(id)) this.bodies.set(key, body);
    }
    return { ok: true, images };
  }

  // ---------- Pesquisa ----------

  /** Procura na pasta inteira, no webmail. Texto vazio termina a pesquisa. */
  async find(folderId, field, text, { more = false } = {}) {
    const query = String(text || '').trim();
    if (!query) {
      this.search = null;
      this.emit('change');
      return { ok: true };
    }
    const previous = more ? this.search : null;
    const search = new Search(this.client, {
      folder: folderId, field, query, order: this.orders[folderId] || 'desc', count: (previous?.count || 0) + SEARCH_PAGE,
    });
    if (previous) search.items = previous.items;
    this.search = search;
    this.emit('change');
    return this.#run(async () => {
      if (this.search !== search) return { ok: false, cancelled: true };
      try {
        await search.load(this.lists[folderId]?.messages || []);
        this.emit('change');
        return { ok: true };
      } catch (err) {
        search.status = 'error';
        search.error = err.message;
        return this.#fail(err);
      }
    });
  }

  /** O webmail aberto numa janela pode fazer pesquisas na mesma sessão e trocar os ids temporários. */
  webmailWindow(delta) {
    this.webmailWindows += delta;
    this.client.lastSearch.clear();
  }

  #searchItem(folderId, id) {
    return this.search?.folder === folderId ? this.search.find(String(id)) : undefined;
  }

  /** Ids válidos agora para estes resultados. Para apagar ou marcar spam, confirma sempre. */
  async #targets(items, { confirm = false } = {}) {
    const { search } = this;
    if (confirm || this.webmailWindows || !items.every((i) => search.isCurrent(i))) await search.refresh(items);
    return search.targets(items);
  }

  #split(folderId, ids) {
    const temporary = ids.filter(Search.isTemporary);
    const items = temporary.map((id) => this.#searchItem(folderId, id)).filter(Boolean);
    return { real: ids.filter((id) => !Search.isTemporary(id)), items, missing: items.length < temporary.length };
  }

  /** Pré-visualiza também estas mensagens, que estão à vista na lista. */
  preview(folderId, ids) {
    this.previews = { folder: folderId, ids: ids.filter((id) => !Search.isTemporary(id)).slice(0, PREFETCH) };
    return this.prefetch(folderId);
  }

  /** Lê, devagar, as mensagens à vista e as primeiras da lista que ainda não estão guardadas no Mac. */
  async prefetch(folderId) {
    const run = ++this.prefetchRun;
    const inView = this.previews?.folder === folderId ? this.previews.ids : [];
    const first = (this.lists[folderId]?.messages || []).slice(0, PREFETCH).map((m) => m.id);
    for (const id of new Set([...inView, ...first])) {
      if (this.snippets[`${folderId}/${id}`] !== undefined) continue;
      await wait(this.prefetchDelay);
      while (this.urgent) await this.chain;
      if (run !== this.prefetchRun || this.status !== 'ok') return;
      const msg = this.#find(folderId, id);
      if (!msg || (msg.unread && this.peek === 'broken')) continue;
      try {
        await this.#run(() => this.#prefetchOne(folderId, msg));
      } catch (err) {
        if (err.code === 'auth' || err.code === 'network') { this.#handle(err); return; }
        // Uma mensagem que o servidor não consegue abrir não deve parar as outras.
      }
    }
  }

  async #prefetchOne(folderId, msg) {
    const wasUnread = msg.unread;
    await this.#loadBody(folderId, msg.id);
    if (!wasUnread || this.peek !== 'unknown') return;
    // Primeira vez: confirma no servidor que espreitar não marcou a mensagem como lida.
    await this.#loadList(folderId);
    const after = this.#find(folderId, msg.id);
    if (!after) return;
    if (after.unread) { this.peek = 'ok'; return; }
    this.peek = 'broken';
    await this.client.setRead(folderId, [msg.id], false);
    this.#markLocal(folderId, [msg.id], false);
  }

  setRead(folderId, ids, read) {
    const { real, items } = this.#split(folderId, ids);
    return this.#run(async () => {
      try {
        if (real.length) await this.client.setRead(folderId, real, read);
        if (items.length) {
          for (const [view, rids] of await this.#targets(items)) await this.client.setRead(view, rids, read);
        }
        this.#markLocal(folderId, ids, read);
        return { ok: true };
      } catch (err) {
        return this.#fail(err);
      }
    });
  }

  // ---------- Enviar ----------

  #setAccount() {
    const { account } = this.client;
    this.account = {
      email: accountEmail(account), identities: this.client.identities(), maxRecipients: Number(account.cos?.max_rcpt) || undefined,
    };
  }

  /** Endereços já vistos no correio, os mais frequentes primeiro, para sugerir ao escrever. */
  contacts() {
    const seen = new Map();
    for (const [folderId, { messages }] of Object.entries(this.lists)) {
      if (folderId === FOLDER.spam || folderId === FOLDER.trash) continue;
      for (const { from } of messages) {
        const key = from.email.toLowerCase();
        if (!key.includes('@') || key === this.account?.email?.toLowerCase()) continue;
        const known = seen.get(key) || { email: from.email, name: '', count: 0 };
        seen.set(key, { ...known, name: known.name || from.name, count: known.count + 1 });
      }
    }
    return [...seen.values()].sort((a, b) => b.count - a.count).slice(0, 300).map(({ email, name }) => ({ email, name }));
  }

  /**
   * Prepara uma resposta ('reply', 'reply_all') ou um reencaminhamento ('forward').
   * O resultado `source` volta a ser entregue em send() ou saveDraft().
   */
  openSource(folderId, id, type) {
    const item = this.#searchItem(folderId, id);
    const ref = { folder: folderId, id: String(id), item, search: item && this.search };
    const from = item?.m.from || this.#find(folderId, id)?.from;
    return this.#run(async () => {
      try {
        if (!item && Search.isTemporary(id)) throw new SapoError('server', 'Repita a pesquisa e tente de novo.');
        const [view, rid] = await this.#locate(ref);
        const data = await this.client.composeFrom(view, rid, type, { sent: folderId === FOLDER.sent });
        if (type !== 'forward' && !data.to.length && from?.email) data.to = [from];
        let attachments = data.attachments.map((a) => ({ ...a, copy: false }));
        if (type === 'forward' && !attachments.length) {
          // O webmail não juntou os anexos do original: a app descarrega-os e junta-os ao enviar.
          const original = await this.client.message(view, rid);
          attachments = original.attachments.map((a) => ({ name: a.name, size: a.size, bytes: 0, copy: true }));
        }
        return { ok: true, source: { ...data, attachments, ref, type } };
      } catch (err) {
        return { ...this.#fail(err), code: err.code };
      }
    });
  }

  /** Onde está agora a mensagem original: [pasta, id]. */
  async #locate({ folder, id, item, search }) {
    if (!item || !Search.isTemporary(id)) return [folder, id];
    await search.refresh([item]);
    const [[view, [rid]]] = search.targets([item]);
    return [view, rid];
  }

  /**
   * Volta a pedir a preparação ao webmail mesmo antes de enviar, porque a primeira pode ter sido
   * feita noutra sessão: aí a mensagem seguiria sem os anexos do original e sem aviso.
   */
  async #withSource(message) {
    const { source, removed = [], quoted = true } = message;
    if (!source) return message;
    const { ref, type, attachments } = source;
    const kept = attachments.filter((_, i) => !removed.includes(i));
    const files = [...message.files];
    let base;
    try {
      const [view, rid] = await this.#locate(ref);
      base = await this.client.composeFrom(view, rid, type, { sent: ref.folder === FOLDER.sent });
      const names = (list) => JSON.stringify(list.map((a) => a.name));
      if (base.subject !== source.subject || names(base.attachments) !== names(attachments.filter((a) => !a.copy))) {
        throw new SapoError('server', 'A mensagem original mudou.');
      }
      if (kept.some((a) => a.copy)) {
        const original = await this.client.message(view, rid);
        for (const [i, a] of attachments.entries()) {
          if (removed.includes(i)) continue;
          const now = original.attachments[i];
          if (now?.name !== a.name || !now.url) throw new SapoError('server', `Não foi possível juntar o anexo "${a.name}".`);
          const data = Buffer.from(await (await this.client.attachment(now.url, a.name)).arrayBuffer());
          files.push({ name: a.name, type: mimeType(a.name), size: data.length, data });
        }
      }
    } catch (err) {
      if (err.code !== 'server') throw err;
      if (kept.length) {
        throw new SapoError('server', 'Os anexos da mensagem original não estão disponíveis; ela pode ter mudado de pasta. Retire-os, ou reencaminhe de novo a partir da pasta onde ela está.');
      }
      // O original já não está lá, mas o que se escreveu e a citação que se viu podem seguir.
      base = { cacheid: attachments.length ? null : source.cacheid, hmac: attachments.length ? null : source.hmac, body: source.body, attachments: [] };
    }
    for (const i of removed) {
      if (base.attachments[i]) await this.client.detach(base.cacheid, base.attachments[i].num);
    }
    const problem = checkFiles(files);
    if (problem) throw new SapoError('server', problem);
    return { ...message, files, html: withQuote(message.html, quoted ? base.body : ''), base };
  }

  /** Mostra logo na lista que a mensagem original foi respondida. */
  async #refreshAfter(folderIds) {
    for (const id of new Set(folderIds)) if (this.lists[id]) await this.#loadList(id).catch(() => {});
  }

  /**
   * Envia. O resultado é um de três: { ok: true } seguiu; { ok: false } não seguiu;
   * { ok: false, doubt } não se sabe, e `doubt` serve para confirmar mais tarde com wasSent().
   */
  send(message, onProgress) {
    return this.#run(async () => {
      try {
        await this.client.connect();
        this.#setAccount();
        const doubt = { after: await this.#newestSent(), subject: message.subject };
        const { sent, warning } = await this.client.send(await this.#withSource(message), onProgress);
        if (!sent && !await this.#findSent(doubt, this.confirmWaits)) {
          this.emit('change');
          return { ok: false, doubt, error: warning || 'A ligação falhou durante o envio.' };
        }
        await this.#refreshAfter([FOLDER.sent, ...(message.source ? [message.source.ref.folder] : [])]);
        return { ok: true, warning };
      } catch (err) {
        return { ...this.#fail(err), code: err.code };
      }
    });
  }

  /** Volta a procurar nos Enviados uma mensagem em dúvida. sent: null quando não dá para saber. */
  wasSent(doubt) {
    return this.#run(async () => {
      try {
        await this.client.connect();
        if (doubt.after === null) return { ok: true, sent: null };
        const { messages } = await this.client.list(FOLDER.sent, { count: 10 });
        return { ok: true, sent: isIn(messages, doubt) };
      } catch (err) {
        return { ...this.#fail(err), code: err.code };
      }
    });
  }

  async #newestSent() {
    try {
      const { messages } = await this.client.list(FOLDER.sent, { count: 10 });
      return Math.max(0, ...messages.map((m) => Number(m.id)));
    } catch (err) {
      if (err.code !== 'server') throw err;
      return null; // sem lista dos Enviados não dá para confirmar depois, mas dá para enviar
    }
  }

  async #findSent(doubt, waits) {
    if (doubt.after === null) return false;
    for (const ms of waits) {
      await wait(ms);
      const found = await this.client.list(FOLDER.sent, { count: 10 }).catch(() => null);
      if (found && isIn(found.messages, doubt)) return true;
    }
    return false;
  }

  saveDraft(message, onProgress) {
    return this.#run(async () => {
      try {
        await this.client.connect();
        this.#setAccount();
        await this.client.saveDraft(await this.#withSource(message), onProgress);
        await this.#refreshAfter([FOLDER.drafts]);
        return { ok: true };
      } catch (err) {
        return { ...this.#fail(err), code: err.code };
      }
    });
  }

  // ---------- Apagar, spam, repor e anular ----------

  /** No Lixo e no Spam o webmail apaga de vez; nas outras pastas dá para anular. */
  remove(folderId, ids) {
    const forever = folderId === FOLDER.trash || folderId === FOLDER.spam;
    return this.#act(folderId, ids, (view, list) => this.client.remove(view, list), forever ? null : FOLDER.trash);
  }

  reportSpam(folderId, ids, isSpam) {
    return this.#act(folderId, ids, (view, list) => this.client.reportSpam(view, list, isSpam), isSpam ? FOLDER.spam : FOLDER.inbox);
  }

  /** Do Lixo para a Caixa de Entrada. */
  restore(folderId, ids) {
    return this.#act(folderId, ids, (view, list) => this.client.move(view, FOLDER.inbox, list), FOLDER.inbox);
  }

  /** Desfaz o último apagar, spam ou repor, mesmo que ainda esteja a decorrer. */
  async undoLast() {
    await this.acting;
    const last = this.moves.pop();
    if (!last) return { ok: false, empty: true };
    const { from, to, messages } = last;
    return this.#run(async () => {
      try {
        const ids = await this.#locateMoved(to, messages);
        if (from === FOLDER.inbox) for (const m of messages) this.returned.add(identity(m));
        // Entre a Caixa de Entrada e o Spam, desfaz-se pelo mesmo pedido, para o filtro do SAPO também saber.
        if (to === FOLDER.spam && from === FOLDER.inbox) await this.client.reportSpam(to, ids, false);
        else if (to === FOLDER.inbox && from === FOLDER.spam) await this.client.reportSpam(to, ids, true);
        else await this.client.move(to, from, ids);
        const { messages: left } = await this.client.list(to, { count: PAGE });
        if (left.some((m) => ids.includes(m.id))) throw new SapoError('server', 'O webmail não moveu a mensagem.');
        await this.#loadList(from);
        await this.#refreshAfter([to]);
        await this.#reloadSearch();
        const wanted = new Set(messages.map(identity));
        return { ok: true, folder: from, count: ids.length, ids: this.lists[from].messages.filter((m) => wanted.has(identity(m))).map((m) => m.id) };
      } catch (err) {
        this.moves.push(last);
        return this.#fail(err);
      }
    });
  }

  /**
   * Ids que as mensagens têm agora na pasta para onde foram. O webmail dá-lhes outro número ao
   * mudar de pasta: se houver iguais, as que acabaram de chegar são as de número mais alto.
   */
  async #locateMoved(folderId, messages) {
    for (const count of [PAGE, FAR]) {
      const listed = await this.client.list(folderId, { count });
      const ids = [];
      for (const key of new Set(messages.map(identity))) {
        const same = listed.messages.filter((m) => identity(m) === key).map((m) => m.id).sort((a, b) => b - a);
        ids.push(...same.slice(0, messages.filter((m) => identity(m) === key).length));
      }
      if (ids.length === messages.length) return ids;
      if (listed.messages.length >= listed.total) break;
    }
    const name = this.folders.find((f) => f.id === folderId)?.name;
    throw new SapoError('server', `A mensagem já não está na pasta ${name} do webmail.`);
  }

  async #reloadSearch() {
    if (!this.search) return;
    await this.search.load(this.lists[this.search.folder]?.messages || []).catch(() => {});
    this.emit('change');
  }

  /** `to`: pasta para onde o webmail as leva, ou null se não der para anular. */
  #act(folderId, ids, action, to) {
    const task = this.#perform(folderId, ids, action, to);
    this.acting = Promise.allSettled([this.acting, task]);
    return task;
  }

  async #perform(folderId, ids, action, to) {
    const { real, items, missing } = this.#split(folderId, ids);
    if (missing) return { ok: false, error: 'Repita a pesquisa e tente de novo.' };
    const messages = [...real.map((id) => this.known(folderId, id)), ...items.map((i) => i.m)];
    if (messages.some((m) => !m)) return { ok: false, error: 'Abra a pasta outra vez e repita.' };
    if (to === FOLDER.inbox) for (const m of messages) this.returned.add(identity(m));
    const result = await this.#actOn(folderId, { real, items }, action);
    if (!result.ok) return result;
    // Depois de apagar de vez não se anula nada anterior: pareceria que essa mensagem ia voltar.
    if (to) this.moves = [...this.moves, { from: folderId, to, messages }].slice(-MAX_UNDO);
    else this.moves = [];
    return { ...result, undo: Boolean(to) };
  }

  async #actOn(folderId, { real, items }, action) {
    const results = await Promise.all([
      real.length ? this.#moveAway(folderId, real, () => action(folderId, real)) : { ok: true },
      items.length ? this.#moveFound(items, action) : { ok: true },
    ]);
    return results.find((r) => !r.ok) || results[0];
  }

  /** O mesmo que #moveAway, para resultados de pesquisa que não estão na lista carregada. */
  #moveFound(items, action) {
    const { search } = this;
    const hide = (gone) => {
      for (const i of items) i.gone = gone;
      this.emit('change');
    };
    hide(true);
    return this.#run(async () => {
      try {
        if (this.search !== search) throw new SapoError('server', 'A pesquisa mudou. Repita-a e tente de novo.');
        for (const [view, rids] of await this.#targets(items, { confirm: true })) await action(view, rids);
        await search.refresh(items);
        if (items.some((i) => i.matches)) throw new SapoError('server', 'O webmail não moveu a mensagem.');
        await this.#loadList(search.folder);
        return { ok: true };
      } catch (err) {
        hide(false);
        return this.#fail(err);
      }
    });
  }

  /**
   * Tira as mensagens da lista já, executa no webmail e volta a ler a pasta para confirmar.
   * Se o webmail não fizer o que foi pedido, a mensagem volta a aparecer e a app diz porquê.
   */
  #moveAway(folderId, ids, action) {
    const before = this.lists[folderId];
    const found = ids.map((id) => this.#searchItem(folderId, id)).filter(Boolean);
    const wanted = new Map([
      ...found.map((i) => [i.id, i.m]),
      ...(before?.messages || []).filter((m) => ids.includes(m.id)).map((m) => [m.id, m]),
    ]);
    // Mensagens abertas de um aviso ou noutra janela, que podem não estar na lista carregada.
    const loose = new Map(ids.filter((id) => !wanted.has(id)).map((id) => [id, this.known(folderId, id)]));
    const hide = () => {
      const list = this.lists[folderId];
      if (list) this.lists[folderId] = { ...list, messages: list.messages.filter((m) => !wanted.has(m.id)) };
      for (const i of found) i.gone = true;
      this.emit('change');
    };
    hide();

    return this.#run(async () => {
      try {
        // Nunca agir sobre uma lista antiga: os ids têm de continuar a ser as mesmas mensagens.
        if (Date.now() - (this.verified[folderId] || 0) > STALE_FOR_ACTIONS) {
          await this.#loadList(folderId);
          for (const [id, m] of wanted) assertSame(this.#find(folderId, id), m);
          hide();
        }
        const reach = loose.size ? await this.#confirm(folderId, loose) : 0;
        await action();
        if (reach) {
          const { messages } = await this.client.list(folderId, { count: reach });
          if (messages.some((m) => loose.has(m.id))) throw new SapoError('server', 'O webmail não moveu a mensagem.');
        }
        await this.#loadList(folderId);
        const left = [...wanted.keys()].filter((id) => this.#find(folderId, id));
        if (left.length) throw new SapoError('server', 'O webmail não moveu a mensagem.');
        for (const order of Object.keys(this.kept[folderId])) {
          this.kept[folderId][order] = this.kept[folderId][order].filter((id) => !wanted.has(id));
        }
        this.#dropOld(folderId);
        return { ok: true };
      } catch (err) {
        for (const i of found) i.gone = false;
        if (!this.verified[folderId] || err.code !== 'server') this.lists[folderId] = before;
        else await this.#loadList(folderId).catch(() => { this.lists[folderId] = before; });
        return this.#fail(err);
      }
    });
  }

  /** Confirma que estas mensagens ainda estão na pasta. Devolve quantas foi preciso listar. */
  async #confirm(folderId, wanted) {
    for (const count of [PAGE, FAR]) {
      const { messages, total } = await this.client.list(folderId, { count });
      const found = [...wanted].map(([id, m]) => [messages.find((x) => x.id === id), m]);
      if (found.some(([now]) => !now) && messages.length < total && count < FAR) continue;
      for (const [now, m] of found) assertSame(now, m);
      return count;
    }
    return 0;
  }

  #fail(err) {
    if (err.code === 'auth' || err.code === 'network') this.#handle(err);
    else this.emit('change');
    return { ok: false, error: err.message };
  }

  #find(folderId, id) {
    return this.lists[folderId]?.messages.find((m) => m.id === String(id));
  }

  #markLocal(folderId, ids, read) {
    let delta = 0;
    for (const id of ids) {
      const copies = [this.#find(folderId, id), this.#searchItem(folderId, id)?.m, this.opened.get(`${folderId}/${id}`)].filter((m) => m && m.unread === read);
      for (const m of copies) m.unread = !read;
      if (copies.length) delta += read ? -1 : 1;
    }
    if (this.unread[folderId] !== undefined) {
      this.unread[folderId] = Math.max(0, Number(this.unread[folderId]) + delta);
    }
    this.emit('change');
  }
}

/** Nunca agir sobre um número que passou a ser de outra mensagem. */
function assertSame(now, before) {
  if (!now) throw new SapoError('server', 'A mensagem já não está nesta pasta do webmail.');
  if (now.subject !== before.subject || now.from.email !== before.from.email) {
    throw new SapoError('server', 'A pasta mudou no webmail. Confirme a mensagem e tente de novo.');
  }
}

/** Há nesta lista dos Enviados uma mensagem posterior com o mesmo assunto? */
const isIn = (messages, { after, subject }) => messages.some((m) => Number(m.id) > after
  && (!subject || m.subject.replace(/\s+/g, ' ').trim() === readable(subject).replace(/\s+/g, ' ').trim()));

function accountEmail(account) {
  const direct = [account.name, account.email, account.mail].find((v) => typeof v === 'string' && v.includes('@'));
  if (direct) return direct;
  const alias = [].concat(account.alias || []).find((v) => typeof v === 'string' && v.includes('@'));
  return alias || '';
}

module.exports = { Mailbox, MAIN_FOLDERS };

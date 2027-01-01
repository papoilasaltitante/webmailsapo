'use strict';
const { readable } = require('./subject');
const { randomBytes } = require('node:crypto');
// Cliente do SAPO Mail: faz os mesmos pedidos que o webmail (mail.sapo.pt/v7) faz.

const FOLDER = {
  inbox: 'SU5CT1g',
  sent: 'RW52aWFkb3M',
  drafts: 'UmFzY3VuaG9z',
  spam: 'U3BhbQ',
  trash: 'TGl4bw',
};

// Pasta virtual onde o webmail põe os resultados da pesquisa rápida.
const QUICK_SEARCH = 'aW1wc2VhcmNoAGltcHFzZWFyY2g';

// Ordenações do webmail que não são por data: cc, remetente, tamanho, assunto e destinatário.
const NOT_BY_DATE = new Set([2, 4, 6, 7, 8]);
const WIDE_LIMIT = 1000;

// O webmail só aceita reportar até 40 mensagens de spam de cada vez.
const SPAM_LIMIT = 40;

const MAX_IMAGE = 10 * 1024 ** 2;

class SapoError extends Error {
  /** @param {'auth'|'network'|'server'} code */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

class SapoClient {
  /**
   * @param {object} opts
   * @param {(url: string, init: object) => Promise<Response>} opts.fetch fetch com os cookies da sessão
   * @param {string} opts.base   por exemplo https://mail.sapo.pt
   * @param {(line: string) => void} [opts.log] recebe só metadados, nunca conteúdo de mensagens
   */
  constructor({ fetch, base, log = () => {} }) {
    this.fetch = fetch;
    this.base = base.replace(/\/$/, '');
    this.log = log;
    this.token = null;
    this.account = null;
    this.views = new Map(); // folderId -> { cacheid, ids, slice, total, newestFirst }
    this.lastSearch = new Map(); // pasta virtual -> última pesquisa que lá escreveu (ver search.js)
  }

  /** Confirma que há sessão iniciada e obtém o token anti-CSRF. */
  async connect() {
    this.token = null;
    const sessionHash = await this.#checkin();

    const res = await this.#request('POST', '/v7/webmail.php', {});
    const json = await this.#json(res);
    const server = json?.response?.results?.server;
    if (!json?.response?.success || !server?.security?.csrf_token) {
      throw new SapoError('auth', 'O SAPO Mail pediu novo início de sessão.');
    }
    // O próprio webmail trata um hash diferente como sessão de outra conta.
    if (sessionHash !== server.account?.shash) {
      throw new SapoError('auth', 'A sessão do SAPO Mail mudou de conta.');
    }
    this.token = server.security.csrf_token;
    this.account = server.account || {};
    return this.account;
  }

  /** Endereços de envio da conta, com a assinatura de cada um, pela ordem do webmail. */
  identities() {
    return [].concat(this.account?.identities || []).map((i, index) => ({
      index, name: i.fullname || '', email: i.from_addr || '', signature: i.signature_html || '',
      bcc: [].concat(i.bcc_addr || []).map(String).filter(Boolean), default: Boolean(i.default),
    }));
  }

  /** Mantém a sessão viva; o webmail faz o mesmo de 2 em 2 minutos. */
  async keepAlive() {
    await this.#checkin();
  }

  /** Sem sessão, o SAPO responde 302; com sessão, 200 e o hash da sessão num cabeçalho. */
  async #checkin() {
    const res = await this.#request('GET', '/checkin/login.php');
    const hash = res.headers.get('x-pt-ss');
    if (res.status !== 200 || !hash) {
      this.token = null;
      throw new SapoError('auth', 'Sem sessão iniciada no SAPO Mail.');
    }
    return hash;
  }

  /** @returns {Promise<{folders: object[], unread: Record<string, number>}>} */
  async folders() {
    const { tasks } = await this.#imp('listmailboxesApi', { all: 1 });
    const folders = (tasks['imp:mailbox']?.a || []).map((f) => ({
      id: f.m,
      name: f.l,
      parent: f.pa || null,
      level: f.t ? f.t.split('.').length : 1,
    }));
    return { folders, unread: tasks['imp:poll'] || {} };
  }

  /**
   * Lista `count` mensagens de uma pasta: as mais recentes ('desc') ou as mais antigas ('asc').
   * Não muda a ordem escolhida no webmail: quando ela é a contrária, pede o fim da lista e inverte.
   */
  async list(folderId, { count = 50, order = 'desc', quick = null } = {}) {
    const known = this.views.get(folderId);
    let newestFirst = known?.newestFirst ?? true;
    let total = quick ? 0 : known?.total || 0;
    let extra = quick || {};
    let wide = false;

    for (let attempt = 0; ; attempt++) {
      const fromEnd = (order === 'asc') === newestFirst;
      const end = fromEnd && total ? (wide ? Math.min(total, WIDE_LIMIT) : total) : count;
      const start = fromEnd && !wide ? Math.max(1, end - count + 1) : 1;
      const slice = `${start}:${end}`;
      const { vp, unread } = await this.#page(folderId, slice, extra);

      const rows = Number(vp.totalrows ?? Object.keys(vp.data || {}).length);
      const { sortby, sortdir } = vp.metadata || {};
      const serverNewestFirst = sortdir === undefined ? newestFirst : Number(sortdir) === 1;
      if (attempt < 4) {
        if (NOT_BY_DATE.has(Number(sortby)) && !extra.sortby) {
          extra = { ...extra, sortby: 1, sortdir: 1 };
          continue;
        }
        const reversed = serverNewestFirst !== newestFirst;
        const incomplete = fromEnd && rows !== end && !(start === 1 && rows <= end) && !wide;
        if (reversed || incomplete) {
          newestFirst = serverNewestFirst;
          total = rows;
          continue;
        }
      }

      const position = vp.rowlist || {};
      let messages = Object.keys(vp.data || {})
        .sort((a, b) => (position[a] ?? Infinity) - (position[b] ?? Infinity) || Number(b) - Number(a))
        .map((id) => toMessage(id, vp.data[id]));
      if (fromEnd) {
        const first = Number(position[messages[0]?.id]);
        if (start > 1 && first !== start && !wide) { wide = true; continue; }
        if (wide && rows > WIDE_LIMIT) {
          throw new SapoError('server', 'O SAPO Mail não devolveu as mensagens mais antigas desta pasta.');
        }
        messages = messages.slice(-count).reverse();
      }
      this.views.set(folderId, {
        cacheid: vp.cacheid, ids: messages.map((m) => m.id), slice, total: rows, newestFirst: serverNewestFirst,
      });
      return { messages, total: rows, unread };
    }
  }

  async #page(folderId, slice, extra) {
    const { tasks } = await this.#imp('viewport', {
      view: folderId,
      viewport: JSON.stringify({
        view: folderId, initial: 1, force: 1, checkcache: 1, slice, ...extra,
      }),
    });
    const vp = tasks['imp:viewport'];
    if (!vp || vp.error) {
      throw new SapoError('server', 'O SAPO Mail não devolveu a lista de mensagens.');
    }
    return { vp, unread: tasks['imp:poll'] || {} };
  }

  /** Pesquisa rápida do webmail numa pasta. field: 'all' (tudo) ou 'recip' (participantes). */
  quickSearch(folderId, field, text, opts) {
    return this.list(QUICK_SEARCH, {
      ...opts, quick: { qs: 'quicksearch', qsearch: text, qsearchfield: field, qsearchmbox: folderId },
    });
  }

  /** Pesquisa avançada por remetente. Devolve o id da pasta virtual com os resultados. */
  async createSenderSearch(folderId, text) {
    if (!this.token) await this.connect();
    const res = await this.#request('POST', '/v7/imp/basic.php?page=search', {
      criteria_form: JSON.stringify([{ n: false, t: 'from', v: text }]),
      mboxes_form: JSON.stringify({ mbox: [folderId] }),
      token: this.token,
    });
    const response = (await this.#json(res))?.response;
    if (res.headers.get('x-ptmail-location') || response?.results?.redirect) {
      this.token = null;
      throw new SapoError('auth', 'A sessão do SAPO Mail terminou.');
    }
    const view = response?.results?.search_mbox;
    this.log(`pesquisa por remetente resposta=${describe(response)}`);
    if (!response?.success || !view) throw new SapoError('server', 'O SAPO Mail não aceitou a pesquisa por remetente.');
    return view;
  }

  /**
   * Conteúdo de uma mensagem. `peek` pede ao servidor para não a marcar como lida.
   */
  async message(folderId, id) {
    const { tasks } = await this.#imp('showMessage', {
      buid: id, flag_config: 1, is_list: 1, preview: 1, peek: 1,
      view: folderId,
      viewport: this.#viewport(folderId),
    });
    const entry = (tasks['imp:message'] || []).find((m) => String(m.buid) === String(id));
    const data = entry?.data;
    if (!data || data.error) {
      throw new SapoError('server', 'O SAPO Mail não devolveu esta mensagem.');
    }
    return {
      html: data.msgtext || data.body || '',
      parts: (data.md || []).filter((p) => p[0] === 'html').map((p) => ({ id: p[1], html: p[2] || '' })),
      fullDate: String(data.fulldate || data.localdate || '').replace(/[[\]]/g, ''),
      from: (data.from?.addr || []).map(toAddress)[0] || null,
      to: (data.to?.addr || []).map(toAddress),
      cc: (data.cc?.addr || []).map(toAddress),
      attachments: (data.atc?.list || []).map((a, i) => ({
        name: stripTags(a.description_raw) || `anexo-${i + 1}`,
        size: typeof a.size === 'number' ? formatSize(a.size) : stripTags(a.size),
        url: a.download_url || null,
      })),
    };
  }

  /** Abre a transferência de um anexo. O endereço vem do webmail e só pode ser do próprio webmail. */
  async attachment(url, name) {
    const target = new URL(url, `${this.base}/v7/`);
    if (target.origin !== new URL(this.base).origin) {
      this.log(`anexo noutro servidor recusado: ${target.host}`);
      throw new SapoError('server', 'O anexo está fora do webmail. Abra a mensagem no webmail para o descarregar.');
    }
    await this.keepAlive();
    const res = await this.#request('GET', target.pathname + target.search, null, { timeout: 15 * 60 * 1000 });
    const type = res.headers.get('content-type') || '';
    if (res.status !== 200 || !res.body) {
      throw new SapoError('server', `O SAPO Mail não entregou o anexo (erro ${res.status}).`);
    }
    // Quando algo falha, o webmail devolve uma página em vez do ficheiro.
    if (/text\/html/i.test(type) && !/\.x?html?$/i.test(name) && !res.headers.get('content-disposition')) {
      throw new SapoError('server', 'O SAPO Mail devolveu uma página em vez do anexo.');
    }
    return res;
  }

  /**
   * Imagem embutida numa mensagem, como data:, ou null se o webmail não a der. O endereço vem do
   * HTML da mensagem, por isso só se aceita o que o webmail usa para mostrar partes de mensagens.
   */
  async embedded(url) {
    const target = embeddedUrl(url, this.base);
    if (!target) return null;
    const res = await this.#request('GET', target.pathname + target.search, null, { timeout: 60 * 1000 });
    const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (res.status !== 200 || !/^image\/[a-z0-9.+-]+$/.test(type)) return null;
    const data = Buffer.from(await res.arrayBuffer());
    return data.length && data.length <= MAX_IMAGE ? `data:${type};base64,${data.toString('base64')}` : null;
  }

  // ---------- Enviar ----------

  /**
   * Pede ao webmail uma resposta ou um reencaminhamento já preparado: destinatários, assunto,
   * citação e anexos do original. O `cacheid` liga a mensagem à original (e à conversa), mas só
   * vale na sessão atual.
   * @param {'reply'|'reply_all'|'forward'} type
   */
  async composeFrom(folderId, id, type, { sent = false } = {}) {
    const [action, serverType] = type === 'forward' ? ['ptGetForwardData', 'forward_auto'] : ['getReplyData', sent ? 'reply_auto' : type];
    const { tasks } = await this.#imp(action, { buid: id, view: folderId, type: serverType, format: 'html' });
    const data = tasks['imp:compose-data'];
    const { cacheid, hmac } = tasks['imp:compose'] || {};
    if (!data || !cacheid) throw new SapoError('server', 'O SAPO Mail não preparou a mensagem.');
    const people = (list) => [].concat(list || []).map((a) => ({
      name: a.p || '', email: [a.e, a.b, /<([^<>]+)>\s*$/.exec(a.v || '')?.[1], a.v].find((v) => String(v || '').includes('@')) || '',
    })).filter((a) => a.email);
    return {
      cacheid, hmac, subject: readable(data.subject), body: data.body || '', identity: data.identity ?? null,
      to: people(data.addr?.to), cc: people(data.addr?.cc), bcc: people(data.addr?.bcc),
      attachments: [].concat(tasks['imp:compose-atc'] || []).map((a) => ({
        num: a.num, name: stripTags(a.name) || 'anexo', bytes: Number(a.rawSize) || 0,
        size: Number(a.rawSize) ? formatSize(Number(a.rawSize)) : stripTags(a.size),
      })),
    };
  }

  /** Retira um anexo do original. Se o webmail não o retirar, responde com um erro. */
  async detach(cacheid, num) {
    const { ok } = await this.#imp('deleteAttach', { quiet: 0, atc_indices: `[${Number(num)}]`, imp_compose: cacheid });
    if (!ok) throw new SapoError('server', 'O SAPO Mail não retirou um dos anexos.');
  }

  /**
   * Envia uma mensagem. Pressupõe uma sessão acabada de confirmar com connect().
   *
   * O pedido nunca é repetido: se a resposta se perder, a mensagem pode ter seguido na mesma e
   * repetir podia enviá-la duas vezes. Nesse caso devolve sent: null, para se confirmar nos
   * Enviados. Quando lança um erro, é certo que a mensagem não foi enviada.
   * @returns {Promise<{ sent: true | null, warning?: string }>}
   */
  async send(message, onProgress) {
    const fields = await this.#prepare(message, onProgress);
    let json = null;
    let expired = false;
    try {
      const res = await this.#request('POST', '/v7/services.php/imp/sendMessage', fields, { timeout: 2 * 60 * 1000 });
      expired = Boolean(res.headers.get('x-ptmail-location'));
      json = await res.json();
    } catch { /* tratado abaixo: sem resposta legível não se sabe se seguiu */ }
    const { response, errors, warnings } = this.#read('sendMessage', json);
    const reason = [...errors, ...warnings][0];
    const accepted = [true, 1, '1'].includes(response?.success);
    if (accepted) return errors.length ? { sent: null, warning: reason } : { sent: true, warning: reason };
    if (expired || response?.results?.redirect) {
      this.token = null;
      throw new SapoError('auth', 'A sessão do SAPO Mail terminou.');
    }
    if (reason || response?.success !== undefined) throw new SapoError('server', reason || 'O SAPO Mail recusou a mensagem.');
    return { sent: null };
  }

  async saveDraft(message, onProgress) {
    const fields = await this.#prepare(message, onProgress);
    const res = await this.#request('POST', '/v7/services.php/imp/saveDraft', fields, { timeout: 2 * 60 * 1000 });
    const { response, errors, warnings } = this.#read('saveDraft', await this.#json(res));
    if (errors.length || ![true, 1, '1'].includes(response?.success)) {
      throw new SapoError('server', [...errors, ...warnings][0] || 'O SAPO Mail não guardou o rascunho.');
    }
  }

  /** Carrega os anexos para o webmail, um a um, e devolve o formulário da mensagem. */
  async #prepare({ from, to, cc, bcc, subject, html, files, base }, onProgress = () => {}) {
    // A sessão pode ter mudado desde que a janela abriu: a mensagem só sai do endereço escolhido.
    const identities = this.identities();
    const identity = identities.find((i) => i.index === from?.index && i.email === from.email)
      || identities.find((i) => i.email === from?.email);
    if (from?.email && identities.length && !identity) {
      throw new SapoError('server', `O endereço ${from.email} já não está disponível nesta conta.`);
    }

    // Numa mensagem nova, tal como no webmail, é a app que escolhe o identificador.
    let composeCache = base?.cacheid || randomBytes(18).toString('hex');
    let composeHmac = base?.hmac;
    for (const [i, file] of files.entries()) {
      onProgress(i + 1, files.length);
      const form = new FormData();
      form.append('MAX_FILE_SIZE', '20000000');
      form.append('composeCache', composeCache);
      form.append('json_return', 'true');
      form.append('file_id', String(i + 1));
      form.append('file_upload[]', new Blob([file.data], { type: file.type }), file.name);
      form.append('token', this.token);
      const res = await this.#request('POST', '/v7/services.php/imp/addAttachment', form, { timeout: 10 * 60 * 1000 });
      const { response, tasks, errors, warnings } = this.#read('addAttachment', await this.#json(res));
      if (errors.length || ![true, 1, '1'].includes(response?.success)) {
        throw new SapoError('server', [...errors, ...warnings][0] || `O SAPO Mail não aceitou o anexo "${file.name}".`);
      }
      composeCache = tasks['imp:compose']?.cacheid || composeCache;
      composeHmac = tasks['imp:compose']?.hmac;
    }
    onProgress(0, 0);
    return {
      composeCache, composeHmac, identity: identity?.index, message: html, priority: 'normal', subject,
      to, cc, bcc, save_attachments_select: 1, html: 1, token: this.token,
    };
  }

  /** Apaga: vai para o Lixo; se já estiver no Lixo ou no Spam, o SAPO apaga de vez. */
  async remove(folderId, ids) {
    await this.#mutate('deleteMessages', folderId, ids, {}, { force: 1 });
  }

  async reportSpam(folderId, ids, isSpam) {
    if (ids.length > SPAM_LIMIT) {
      throw new SapoError('server', `O SAPO Mail só aceita ${SPAM_LIMIT} mensagens de cada vez.`);
    }
    await this.#mutate('reportSpam', folderId, ids, { spam: isSpam ? 1 : 0 }, { force: 1 });
  }

  async move(folderId, toId, ids) {
    await this.#mutate('moveMessages', folderId, ids, { mboxto: toId }, { force: 1 });
  }

  async setRead(folderId, ids, read) {
    await this.#mutate('flagMessages', folderId, ids, {
      add: read ? 1 : 0, flags: JSON.stringify(['\\seen']),
    });
  }

  async #mutate(action, folderId, ids, extra, viewportExtra = {}) {
    if (!ids.length || !ids.every((id) => /^\d+$/.test(String(id)))) {
      throw new SapoError('server', 'Identificador de mensagem inválido.');
    }
    const { ok } = await this.#imp(action, {
      buid: ids.join(','), ...extra, view: folderId, viewport: this.#viewport(folderId, viewportExtra),
    });
    if (!ok) throw new SapoError('server', 'O SAPO Mail recusou a operação.');
  }

  #viewport(folderId, extra = {}) {
    const known = this.views.get(folderId);
    const vp = { view: folderId, checkcache: 1, slice: known?.slice || '1:50', ...extra };
    if (known?.cacheid && known.ids.length) {
      vp.cacheid = known.cacheid;
      vp.cache = toSequence(known.ids);
    } else {
      vp.initial = 1;
      vp.force = 1;
    }
    return JSON.stringify(vp);
  }

  async #imp(action, data) {
    if (!this.token) await this.connect();
    let result = await this.#impOnce(action, data);
    if (result === 'expired') {
      // O servidor recusou por falta de sessão, logo nada foi executado: é seguro repetir.
      await this.connect();
      result = await this.#impOnce(action, data);
      if (result === 'expired') throw new SapoError('auth', 'A sessão do SAPO Mail terminou.');
    }
    return result;
  }

  async #impOnce(action, data) {
    const res = await this.#request('POST', `/v7/services.php/imp/${action}`, { ...data, token: this.token });
    if (res.headers.get('x-ptmail-location')) return 'expired';
    const json = await this.#json(res);
    if (json?.response?.results?.redirect) return 'expired';
    const { response, tasks, errors } = this.#read(action, json);
    if (errors.length) throw new SapoError('server', errors[0]);

    return { tasks, ok: response !== false && response?.success !== false && response?.success !== 0 };
  }

  #read(action, json) {
    const response = json?.response;
    const tasks = { ...(json?.tasks || {}) };
    if (response?.action) tasks[`imp:${response.action}`] = response;
    if (action === 'viewport' && response?.view && !tasks['imp:viewport']) tasks['imp:viewport'] = response;

    const texts = (type) => (json?.msgs || []).filter((m) => m.type === type).map((m) => stripTags(m.message));
    const errors = texts('horde.error');
    const warnings = texts('horde.warning');
    if (response?.messages?.error) errors.push(String(response.messages.error));
    this.log(`${action} tarefas=[${Object.keys(tasks)}] resposta=${describe(response)} erros=${errors.length} avisos=${warnings.length}`);
    return { response, tasks, errors, warnings };
  }

  async #request(method, path, data, { timeout = 30000 } = {}) {
    const init = {
      method,
      credentials: 'include',
      cache: 'no-store',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      signal: AbortSignal.timeout(timeout),
    };
    if (data instanceof FormData) {
      // Vai num só bloco, com o tamanho declarado, e sem os cabeçalhos extra: é como o webmail carrega ficheiros.
      const encoded = new Response(data);
      init.headers = { 'Content-Type': encoded.headers.get('content-type') };
      init.body = Buffer.from(await encoded.arrayBuffer());
    } else if (data) {
      init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
      init.headers['X-A'] = '1';
      init.body = new URLSearchParams(
        Object.entries(data)
          .flatMap(([k, v]) => (Array.isArray(v) ? v.map((x, i) => [`${k}[${i}]`, x]) : [[k, v]]))
          .filter(([, v]) => v !== undefined && v !== null),
      ).toString();
    }
    const started = Date.now();
    let res;
    try {
      res = await this.fetch(this.base + path, init);
    } catch (err) {
      this.log(`${method} ${path.split('?')[0]} falhou: ${err.message}`);
      throw new SapoError('network', 'Sem ligação ao SAPO Mail.');
    }
    this.log(`${method} ${path.split('?')[0]} ${res.status} ${Date.now() - started}ms`);
    if (res.status >= 500) throw new SapoError('network', `O SAPO Mail está com problemas (erro ${res.status}).`);
    return res;
  }

  async #json(res) {
    try {
      return await res.json();
    } catch {
      throw new SapoError('server', 'O SAPO Mail respondeu num formato inesperado.');
    }
  }
}

function toMessage(id, d) {
  const flags = (d.flag || []).map((f) => String(f).toLowerCase());
  const people = [].concat(d.from || []);
  return {
    id: String(id),
    subject: readable(d.subject),
    from: toAddress(people[0]),
    others: Math.max(0, people.length - 1),
    // O webmail só junta esta etiqueta ("Para:" ou "De:") quando a pessoa não é a que a pasta faz esperar.
    labelled: Boolean(d.fromlabel),
    date: d.date || '',
    dateRaw: d.dateRaw ?? null,
    size: d.size || '',
    unread: !flags.includes('\\seen'),
    flagged: flags.includes('\\flagged'),
    answered: flags.includes('\\answered'),
    forwarded: flags.includes('$forwarded'),
    attachments: flags.includes('attach'),
  };
}

function toAddress(a) {
  if (!a) return { name: '', email: '' };
  if (typeof a === 'string') return { name: a, email: '' };
  const raw = a.v || a.raw || '';
  return { name: a.p || (a.b ? '' : raw), email: a.b || '' };
}

/** Endereço de uma parte de mensagem no webmail, ou null se for outra coisa qualquer. */
function embeddedUrl(url, base) {
  try {
    const u = new URL(url, `${base}/v7/`);
    const ours = u.origin === new URL(base).origin && /^\/v7\/(.+\/)?view\.php$/.test(u.pathname);
    return ours && u.searchParams.get('actionID') === 'view_attach' ? u : null;
  } catch { return null; }
}

/** [1,2,3,7] -> "1:3,7" */
function toSequence(ids) {
  const sorted = ids.map(Number).sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < sorted.length;) {
    let j = i;
    while (sorted[j + 1] === sorted[j] + 1) j++;
    out.push(i === j ? `${sorted[i]}` : `${sorted[i]}:${sorted[j]}`);
    i = j + 1;
  }
  return out.join(',');
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 ** 2).toFixed(1).replace('.', ',')} MB`;
}

const stripTags = (s) => String(s || '').replace(/<[^>]*>/g, '').trim();

const describe = (r) => (r && typeof r === 'object' ? `{${Object.keys(r)}}` : String(r));

module.exports = { SapoClient, SapoError, FOLDER, QUICK_SEARCH, SPAM_LIMIT, toSequence, formatSize };

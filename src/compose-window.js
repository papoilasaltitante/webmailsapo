'use strict';
// Janela de escrita (nova, resposta ou reencaminhamento): escrever, anexar, enviar e guardar como rascunho.
const { BrowserWindow, Menu, dialog, ipcMain } = require('electron');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { buildMessage, checkFiles, describeFile, formatPeople } = require('./compose');
const { formatSize } = require('./sapo-client');
const { Search } = require('./search');
const { explain } = require('./storage');
const { frame } = require('./frame');

const KEEP_EVERY = 2000; // ms entre cópias locais do que se está a escrever

/**
 * @param {object} deps
 * @param {() => import('./mailbox').Mailbox} deps.mailbox
 * @param {() => Promise<boolean>} deps.renewSession tenta recuperar a sessão, pedindo para entrar se for preciso
 * @param {(win: BrowserWindow) => void} deps.restrictNavigation
 * @param {(text: string) => void} deps.onDone mensagem enviada ou guardada
 * @param {import('./unsent').Unsent} deps.unsent cópias cifradas do que ainda não foi enviado
 */
function createComposer({ mailbox, renewSession, restrictNavigation, onDone, log, unsent }) {
  const TITLES = { new: 'Nova mensagem', reply: 'Responder', reply_all: 'Responder a todos', forward: 'Reencaminhar' };
  const BLANK = { to: '', cc: '', subject: '', text: '' };

  // Uma por janela. `source` é a mensagem original já preparada pelo webmail, `removed` os anexos
  // dela que se retiraram, `initial` o que a janela trazia preenchido e `restored` o que ficou por
  // enviar da última vez.
  const open = new Map();

  /**
   * @param {{ type: 'reply'|'reply_all'|'forward', folder: string, id: string }} [original]
   * @param {object} [restored] cópia local a recuperar (ver keep)
   */
  function openWindow(original, restored = null) {
    const type = original && TITLES[original.type] ? original.type : 'new';
    const win = new BrowserWindow({
      width: 720, height: type === 'new' ? 600 : 740, minWidth: 480, minHeight: 380, title: TITLES[type],
      ...frame, backgroundColor: '#ffffff',
      webPreferences: { preload: path.join(__dirname, 'compose-preload.js'), sandbox: true, contextIsolation: true },
    });
    const { id } = win.webContents;
    const c = {
      win, type, files: [], content: {}, task: null, doubt: null, asking: false, source: null, removed: new Set(), initial: BLANK,
      key: restored?.key || randomUUID(), original, restored, timer: null, ready: type === 'new',
      // Pede já, enquanto a janela abre: o resultado de uma pesquisa pode mudar entretanto.
      pending: type === 'new' ? null : withSession(() => mailbox().openSource(original.folder, original.id, type)),
    };
    open.set(id, c);
    if (restored) {
      c.content = restored.content;
      c.fileError = addFiles(c, restored.files).error;
      // Se a app fechou a meio de um envio, não se sabe se seguiu: pergunta antes de repetir.
      c.doubt = restored.doubt || (restored.sending ? { after: null, subject: restored.content.subject } : null);
    }
    restrictNavigation(win);
    // ⌘⌫ é do campo de texto, não do menu "Apagar".
    win.webContents.on('before-input-event', (_e, input) => win.webContents.setIgnoreMenuShortcuts(input.key === 'Backspace'));
    win.webContents.on('context-menu', (_e, params) => contextMenu(win, params));
    win.on('close', (e) => { e.preventDefault(); if (!c.task) close(c); });
    win.on('closed', () => { clearTimeout(c.timer); open.delete(id); });
    win.loadFile(path.join(__dirname, 'ui', 'compose.html'));
  }

  /** Corretor ortográfico e cortar/copiar/colar no botão direito. */
  function contextMenu(win, { isEditable, misspelledWord, dictionarySuggestions, editFlags, selectionText }) {
    if (!isEditable) {
      if (selectionText.trim()) Menu.buildFromTemplate([{ role: 'copy', label: 'Copiar' }]).popup({ window: win });
      return;
    }
    const fixes = misspelledWord ? dictionarySuggestions.map((word) => ({ label: word, click: () => win.webContents.replaceMisspelling(word) })) : [];
    Menu.buildFromTemplate([
      ...fixes, ...(fixes.length ? [{ type: 'separator' }] : []),
      { role: 'cut', label: 'Cortar', enabled: editFlags.canCut }, { role: 'copy', label: 'Copiar', enabled: editFlags.canCopy },
      { role: 'paste', label: 'Colar', enabled: editFlags.canPaste }, { role: 'selectAll', label: 'Selecionar tudo' },
    ]).popup({ window: win });
  }

  // ---------- Cópia local ----------

  const written = (c) => Boolean(c.files.length || c.removed.size
    || Object.entries(c.initial).some(([f, before]) => String(c.content[f] ?? before).trim() !== before.trim()));

  function keepNow(c, { sending = false } = {}) {
    clearTimeout(c.timer);
    c.timer = null;
    if (!written(c)) { unsent.remove(c.key); return Promise.resolve(); }
    // O resultado de uma pesquisa só existe enquanto ela durar: aí guarda-se o texto, sem o original.
    const lost = Boolean(c.restored?.lost || (c.original && Search.isTemporary(c.original.id)));
    return unsent.save(c.key, {
      original: lost ? null : c.original, lost,
      content: c.content, files: c.files.map((f) => f.path), removed: [...c.removed], doubt: c.doubt, sending,
    }).catch((err) => log(`cópia local: ${err.code || err.name}`));
  }

  /** Guarda, daqui a pouco e cifrado no Mac, o que está escrito. */
  function keep(c) {
    c.timer ||= setTimeout(() => keepNow(c), KEEP_EVERY);
  }

  function forget(c) {
    clearTimeout(c.timer);
    unsent.remove(c.key);
  }

  // ---------- Anexos ----------

  /** Anexos do original que ainda seguem, com a posição que têm nele. */
  const originals = (c) => (c.source?.attachments || []).map((a, i) => ({ ...a, i })).filter((a) => !c.removed.has(a.i));
  const weights = (c) => originals(c).map((a) => ({ size: a.bytes }));

  const fileList = (c, error = null) => ({
    files: [...originals(c).map((a) => ({ name: a.name, size: a.size })), ...c.files.map((f) => ({ name: f.name, size: formatSize(f.size) }))], error,
  });

  function detach(c, index) {
    const own = originals(c);
    if (own[index]) c.removed.add(own[index].i); else c.files.splice(index - own.length, 1);
    keep(c);
    return fileList(c);
  }

  function addFiles(c, paths) {
    let error = null;
    for (const p of paths) {
      if (c.files.some((f) => f.path === p)) continue;
      const file = describeFile(p);
      const problem = file.error || checkFiles([...weights(c), ...c.files, file]);
      if (problem) error = problem; else c.files.push(file);
    }
    keep(c);
    return fileList(c, error);
  }

  async function chooseFiles(c) {
    const { canceled, filePaths } = await dialog.showOpenDialog(c.win, {
      title: 'Anexar ficheiros', buttonLabel: 'Anexar', properties: ['openFile', 'multiSelections'],
    });
    return canceled ? fileList(c) : addFiles(c, filePaths);
  }

  /** Lê os ficheiros do disco agora, para seguirem como estão no momento do envio. */
  function readFiles(c) {
    const files = [];
    for (const { path: p, name } of c.files) {
      const now = describeFile(p);
      if (now.error) return now;
      try {
        files.push({ ...now, data: fs.readFileSync(p) });
      } catch { return { error: `Não foi possível ler o ficheiro "${name}".` }; }
    }
    const error = checkFiles([...weights(c), ...files]);
    return error ? { error } : { files };
  }

  // ---------- Enviar e guardar ----------

  /** Só uma operação de cada vez por janela. */
  function busy(c, fn) {
    if (c.task) return Promise.resolve({ ok: false, cancelled: true });
    c.task = fn().catch((err) => {
      log(`composição: ${err.name}`);
      return { ok: false, error: explain(err) };
    }).finally(() => { c.task = null; });
    return c.task;
  }

  const progress = (c, verb) => (n, total) => {
    if (!c.win.isDestroyed()) c.win.webContents.send('compose:progress', total > 1 ? `A enviar o anexo ${n} de ${total}…` : total ? 'A enviar o anexo…' : verb);
  };

  function prepare(c, draft) {
    const read = readFiles(c);
    if (read.error) return read;
    const built = buildMessage(c.content, { files: read.files, maxRecipients: mailbox().account?.maxRecipients, draft });
    if (built.message && c.source) Object.assign(built.message, { source: c.source, removed: [...c.removed], quoted: c.content.quoted !== false });
    return built;
  }

  /** Se a sessão tiver terminado, nada seguiu: renova-a e tenta outra vez. */
  async function withSession(call) {
    const result = await call();
    return result.code === 'auth' && await renewSession() ? call() : result;
  }

  const fingerprint = (c) => JSON.stringify([c.content, c.files.map((f) => f.path), [...c.removed]]);

  async function send(c) {
    const { message, error, field, value } = prepare(c, false);
    if (error) return { ok: false, error, field, value };

    if (c.doubt) {
      const check = await withSession(() => mailbox().wasSent(c.doubt));
      if (!check.ok) return { ok: false, doubt: true, error: `Ainda não foi possível confirmar se a mensagem seguiu. ${check.error}` };
      if (check.sent) {
        const same = c.doubt.fingerprint === fingerprint(c);
        c.doubt = null;
        if (same) return finish(c, 'A mensagem já tinha sido enviada.');
        return { ok: false, error: 'A versão anterior seguiu e está nos Enviados. Para enviar também esta, carregue de novo em Enviar.' };
      }
      if (!await confirm(c, 'Enviar outra vez?', `${check.sent === null ? 'Não foi possível confirmar se a mensagem seguiu à primeira.' : 'A mensagem não aparece nos Enviados do webmail.'} Se tiver seguido, os destinatários vão recebê-la duas vezes.`, 'Enviar outra vez')) {
        return { ok: false, cancelled: true };
      }
      c.doubt = null;
    }
    if (!message.subject && !await confirm(c, 'Enviar sem assunto?', 'O campo Assunto está vazio.', 'Enviar')) return { ok: false, cancelled: true };

    const sentVersion = fingerprint(c);
    await keepNow(c, { sending: true });
    const result = await withSession(() => mailbox().send(message, progress(c, 'A enviar…')));
    if (result.ok) return finish(c, result.warning ? `Mensagem enviada. O webmail avisou: ${result.warning}` : 'Mensagem enviada.');
    if (result.doubt) {
      c.doubt = { ...result.doubt, fingerprint: sentVersion };
      keepNow(c);
      return { ok: false, doubt: true, error: `Não foi possível confirmar se a mensagem seguiu. ${result.error} Veja nos Enviados antes de tentar de novo.` };
    }
    keepNow(c);
    return { ok: false, error: `A mensagem não foi enviada. ${result.error}` };
  }

  async function confirm(c, message, detail, yes) {
    const { response } = await dialog.showMessageBox(c.win, {
      type: 'question', buttons: [yes, 'Cancelar'], defaultId: 1, cancelId: 1, message, detail,
    });
    return response === 0;
  }

  async function saveDraft(c) {
    const { message, error, field, value } = prepare(c, true);
    if (error) return { ok: false, error: `O rascunho não foi guardado. ${error}`, field, value };
    const result = await withSession(() => mailbox().saveDraft(message, progress(c, 'A guardar o rascunho…')));
    if (!result.ok) return { ok: false, error: `O rascunho não foi guardado. ${result.error}` };
    return finish(c, 'Rascunho guardado no webmail.');
  }

  /** Guarda nos Rascunhos do webmail e fecha a janela, ou diz porque não conseguiu. */
  async function saveAndClose(c) {
    c.win.webContents.send('compose:busy', true);
    const result = await busy(c, () => saveDraft(c));
    if (!result.ok && !c.win.isDestroyed()) c.win.webContents.send('compose:failed', result);
    return result.ok;
  }

  function finish(c, text) {
    forget(c);
    c.win.destroy();
    onDone(text);
    return { ok: true };
  }

  /** Fecha a janela sem perder o que está escrito. Devolve false se o utilizador cancelar. */
  async function close(c) {
    if (c.asking) return false;
    c.asking = true;
    try {
      await c.task;
      if (c.win.isDestroyed()) return true;
      if (written(c)) {
        c.win.show();
        const { response } = await dialog.showMessageBox(c.win, {
          type: 'question', buttons: ['Guardar rascunho', 'Não guardar', 'Cancelar'], defaultId: 0, cancelId: 2,
          message: 'Guardar esta mensagem como rascunho?', detail: 'Fica nos Rascunhos do webmail, onde a pode acabar e enviar.',
        });
        if (response === 2) return false;
        if (response === 0) return await saveAndClose(c);
      }
      forget(c);
      c.win.destroy();
      return true;
    } finally {
      c.asking = false;
    }
  }

  // ---------- Pedidos da janela ----------

  const find = (event) => {
    const c = open.get(event.sender.id);
    if (!c || event.senderFrame !== event.sender.mainFrame) throw new Error('origem não autorizada');
    return c;
  };
  const handle = (channel, fn) => ipcMain.handle(channel, (event, ...args) => fn(find(event), ...args));

  handle('compose:info', async (c) => {
    // Logo a seguir ao arranque a conta ainda pode não ser conhecida: espera um pouco pela assinatura.
    if (!mailbox().account?.identities) await Promise.race([mailbox().chain, new Promise((r) => setTimeout(r, 6000))]);
    const restored = c.restored && { content: c.restored.content, sending: Boolean(c.doubt), lost: Boolean(c.restored.lost), ...fileList(c, c.fileError) };
    return { ...mailbox().account, contacts: mailbox().contacts(), type: c.type, title: TITLES[c.type], restored };
  });
  handle('compose:source', async (c) => {
    const { ok, error, source } = await c.pending;
    if (!ok && c.restored) {
      // O texto recuperado vale mais do que a citação: segue como mensagem nova.
      c.ready = true;
      return { ok: true, lost: true };
    }
    if (!ok) return { ok: false, error: `Não foi possível preparar a mensagem. ${error} Feche esta janela e tente de novo.` };
    c.source = source;
    c.ready = true;
    c.removed = new Set(c.restored?.removed);
    const filled = { to: formatPeople(source.to), cc: formatPeople(source.cc), subject: source.subject };
    c.initial = { ...BLANK, ...filled };
    // O que se recupera já foi mexido por quem o escreveu: vale mais do que o preenchimento do webmail.
    c.content = c.restored ? { ...filled, ...c.content } : { ...c.content, ...filled };
    return { ok: true, ...filled, bcc: formatPeople(source.bcc), identity: source.identity, quote: source.body, ...fileList(c) };
  });
  handle('compose:attach', chooseFiles);
  handle('compose:drop', (c, paths) => addFiles(c, [].concat(paths).filter((p) => typeof p === 'string' && path.isAbsolute(p))));
  handle('compose:detach', (c, index) => detach(c, Number(index)));
  handle('compose:send', (c, content) => { c.content = content; return busy(c, () => send(c)); });
  ipcMain.on('compose:content', (event, content) => {
    const c = find(event);
    c.content = content;
    keep(c);
  });

  return {
    open: (original) => openWindow(original),
    owns: (win) => Boolean(win) && !win.isDestroyed() && open.has(win.webContents.id),
    /** ⌘S na janela de escrita. */
    save(win) {
      const c = win && open.get(win.webContents.id);
      if (c?.ready && !c.task && !c.asking && written(c)) saveAndClose(c);
    },
    /** Volta a abrir o que ficou por enviar se a app ou o Mac foram abaixo. */
    async recover() {
      for (const { id, message } of await unsent.all()) {
        if (![...open.values()].some((c) => c.key === id)) openWindow(message.original || undefined, { ...message, key: id });
      }
    },
    /** Antes de sair ou de mudar de conta. false se o utilizador quiser continuar a escrever. */
    async closeAll() {
      for (const c of [...open.values()]) if (!await close(c)) return false;
      return true;
    },
  };
}

module.exports = { createComposer };

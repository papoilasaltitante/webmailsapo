'use strict';
const {
  app, BrowserWindow, Menu, Notification, Tray, clipboard, dialog, ipcMain, nativeImage, powerMonitor, session, shell,
} = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { SapoClient, SapoError, FOLDER, QUICK_SEARCH } = require('./sapo-client');
const { Mailbox } = require('./mailbox');
const { Search } = require('./search');
const { createComposer } = require('./compose-window');
const { Credentials, AutoLogin } = require('./auto-login');
const autostart = require('./autostart');
const cipher = require('./cipher');
const { frame, icon } = require('./frame');
const { Unsent } = require('./unsent');
const {
  readJson, writeJson, writeFile, BodyStore, safeName, freeName, saveResponse, explain,
} = require('./storage');

// Só em desenvolvimento se pode apontar a app para um servidor de teste.
const dev = !app.isPackaged;
const BASE = (dev && process.env.CORREIO_BASE) || 'https://mail.sapo.pt';
if (dev && process.env.CORREIO_DATA) app.setPath('userData', process.env.CORREIO_DATA);
const MINUTE = Number((dev && process.env.CORREIO_MINUTE_MS) || 60 * 1000);
const SYNC_MINUTES = { default: 2, min: 1, max: 120 };
const KEEP_ALIVE_MINUTES = 2; // o mesmo ritmo do webmail

const LOGIN_URL = `${BASE}/checkin/login.php`;
const LOGIN_ORIGIN = (dev && process.env.CORREIO_LOGIN_ORIGIN) || 'https://login.sapo.pt';
const isMac = process.platform === 'darwin';

let mainWindow = null;
let loginWindow = null;
let mailbox = null;
let client = null;
let sapo = null;      // sessão do browser com os cookies do SAPO
let bodies = null;
let openFolder = FOLDER.inbox;
let composer = null;
let credentials = null;
let tray = null;        // só em Linux
let quitting = false;
let askingToQuit = false;
let settings = {};
let renewing = null;
let lastSaved = null;   // último anexo gravado, para mostrar no Finder
let unsent = null;      // cópias cifradas do que se está a escrever
let recovered = false;  // já se ofereceu o que ficou por enviar da última vez
const readers = new Map();     // id da página -> { win, folder, m }: mensagens abertas em janela própria
const selections = new Map();  // id da página -> o que está selecionado nela

const file = (name) => path.join(app.getPath('userData'), name);

// ---------- Registo de diagnóstico (só metadados, nunca conteúdo das mensagens) ----------

function log(line) {
  const target = file('diagnostico.log');
  try {
    if (fs.existsSync(target) && fs.statSync(target).size > 500_000) fs.renameSync(target, `${target}.antigo`);
    fs.appendFileSync(target, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
  } catch { /* o registo nunca deve impedir a app de funcionar */ }
}

// ---------- Sessão do SAPO ----------
// A palavra-passe é escrita na página do SAPO e só fica guardada se o utilizador o pedir nas
// Definições (ver auto-login.js). Os cookies de sessão não sobrevivem ao fecho da app, por isso
// guardam-se cifrados com o porta-chaves do sistema.

async function saveSessionCookies() {
  if (!await cipher.available()) return;
  const cookies = (await sapo.cookies.get({})).filter((c) => c.session);
  writeFile(file('sessao.bin'), await cipher.encrypt(JSON.stringify(cookies)));
}

async function restoreSessionCookies() {
  if (!fs.existsSync(file('sessao.bin'))) return;
  try {
    const cookies = JSON.parse(await cipher.decrypt(fs.readFileSync(file('sessao.bin'))));
    for (const c of cookies) {
      const host = c.domain.replace(/^\./, '');
      await sapo.cookies.set({
        url: `${c.secure ? 'https' : 'http'}://${host}${c.path}`,
        name: c.name, value: c.value, path: c.path, secure: c.secure, httpOnly: c.httpOnly,
        sameSite: c.sameSite, ...(c.hostOnly ? {} : { domain: c.domain }),
      }).catch(() => {});
    }
  } catch (err) {
    log(`cookies de sessão ignorados: ${err.message}`);
  }
}

const atWebmail = (url) => {
  try {
    const u = new URL(url);
    return u.origin === new URL(BASE).origin && u.pathname.startsWith('/v7');
  } catch { return false; }
};

/**
 * Abre a página de login do SAPO. Com show=false tenta renovar em silêncio, o que resulta
 * enquanto o SAPO ainda se lembrar do utilizador ou houver dados guardados; devolve false se for
 * preciso escrever a senha, o que se percebe por a página do SAPO ficar parada à espera.
 */
function openLogin({ show }) {
  if (loginWindow) {
    if (show) { loginWindow.show(); loginWindow.focus(); }
    return loginWindow.result;
  }
  const win = new BrowserWindow({
    width: 480, height: 720, show, title: 'Entrar no SAPO Mail',
    parent: show && mainWindow ? mainWindow : undefined,
    webPreferences: { session: sapo, sandbox: true },
  });
  loginWindow = win;
  win.result = new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(limit);
      clearTimeout(idle);
      loginWindow = null;
      if (!win.isDestroyed()) win.destroy();
      resolve(ok);
    };
    const giveUp = () => { if (!win.isVisible()) finish(false); };
    const startLimit = () => (show ? null : setTimeout(giveUp, 45_000));
    let limit = startLimit();
    const newAuto = () => new AutoLogin({
      credentials, origin: LOGIN_ORIGIN, log, blocked: () => Boolean(settings.loginBlock), block: (why) => saveSettings({ loginBlock: why }),
    });
    let auto = newAuto();
    let idle = null;
    const check = async () => {
      if (done || !atWebmail(win.webContents.getURL())) return;
      try {
        await client.connect();
        finish(true);
      } catch { /* a página ainda está a tratar do login */ }
    };
    win.webContents.on('did-navigate', check);
    win.webContents.on('did-stop-loading', check);
    win.webContents.on('did-start-loading', () => clearTimeout(idle));
    const settle = async () => {
      clearTimeout(idle);
      if (done || !auto || atWebmail(win.webContents.getURL())) return;
      const waiting = await auto.step(win.webContents);
      clearTimeout(idle);
      if (!done && !show) idle = setTimeout(giveUp, waiting ? 15_000 : 5000);
    };
    win.webContents.on('did-stop-loading', settle);
    /** Recomeça do início com os dados que acabaram de ser guardados. */
    win.restart = async () => {
      auto = null;
      clearTimeout(limit);
      limit = startLimit();
      win.webContents.stop();
      await win.loadURL(LOGIN_URL).catch((err) => log(`login: ${err.message}`));
      if (done) return;
      auto = newAuto();
      settle();
    };
    win.on('closed', () => finish(false));
    win.webContents.setWindowOpenHandler(({ url }) => (/^https:/.test(url)
      ? { action: 'allow', overrideBrowserWindowOptions: { webPreferences: { session: sapo, sandbox: true } } }
      : { action: 'deny' }));
    win.loadURL(LOGIN_URL).catch((err) => log(`login: ${err.message}`));
  });
  return win.result;
}

async function login({ show }) {
  const ok = await openLogin({ show });
  log(`login ${show ? 'visível' : 'silencioso'}: ${ok ? 'com sessão' : 'sem sessão'}`);
  if (ok) {
    if (settings.loginBlock === 'extra') saveSettings({ loginBlock: null });
    await saveSessionCookies().catch((err) => log(`cookies: ${err.message}`));
    await mailbox.sync(openFolder);
  }
  return ok;
}

/** Sessão terminada: tenta renovar sozinha; se não der, avisa uma vez e espera pelo utilizador. */
function onAuthNeeded() {
  if (renewing || loginWindow) return;
  if (!settings.loggedInOnce) { login({ show: true }); return; }
  renewing = login({ show: false }).then((ok) => {
    if (!ok && mailbox.status === 'login') {
      notify('Correio', `${settings.loginBlock === 'rejected' && credentials.user ? 'O SAPO não aceitou os dados guardados nas Definições.' : 'O SAPO pediu para entrar de novo.'} Abra a app e carregue em Entrar.`);
    }
    return ok;
  }).finally(() => { renewing = null; });
}

/** Para quem está à espera da sessão (enviar): tenta em silêncio e, se for preciso, pede para entrar. */
async function renewSession() {
  return (renewing && await renewing) || login({ show: true });
}

// ---------- Janela principal ----------

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1180, height: 760, minWidth: 820, minHeight: 480,
    title: 'Correio', ...frame, backgroundColor: '#ffffff',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), sandbox: true, contextIsolation: true },
    ...(settings.bounds || {}),
  });
  mainWindow.loadFile(path.join(__dirname, 'ui', 'index.html'));
  watchWindow(mainWindow);
  // Fechar a janela não termina a app: continua a verificar o correio.
  mainWindow.on('close', (e) => {
    saveSettings({ bounds: mainWindow.getNormalBounds() });
    if (quitting) return;
    e.preventDefault();
    mainWindow.hide();
    // No Mac é o habitual. Em Linux explica-se da primeira vez, e onde a voltar a encontrar.
    if (!isMac && !settings.toldBackground) {
      saveSettings({ toldBackground: true });
      notify('O Correio continua a verificar o correio', 'Para o voltar a ver, abra-o de novo no menu das aplicações. Para terminar, use Ctrl+Q na janela.');
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

/** Uma mensagem na sua própria janela. */
function openReader(folderId, id) {
  const m = mailbox.known(folderId, id);
  if (!m) return;
  const same = [...readers.values()].find((r) => r.folder === folderId && r.m.id === m.id);
  if (same) { same.win.show(); same.win.focus(); return; }
  const { x, y } = mainWindow.getBounds();
  const offset = 60 + 24 * (readers.size % 8);
  const win = new BrowserWindow({
    x: x + offset, y: y + offset, width: 780, height: 680, minWidth: 420, minHeight: 320,
    title: m.subject || '(sem assunto)', ...frame, backgroundColor: '#ffffff',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), sandbox: true, contextIsolation: true },
  });
  const page = win.webContents.id;
  readers.set(page, { win, folder: folderId, m });
  win.on('closed', () => { readers.delete(page); selections.delete(page); });
  win.loadFile(path.join(__dirname, 'ui', 'index.html'), { query: { solo: '1' } });
  watchWindow(win);
}

const mailWindows = () => [mainWindow, ...[...readers.values()].map((r) => r.win)].filter(Boolean);

function watchWindow(win) {
  restrictNavigation(win);
  win.webContents.on('context-menu', (_e, params) => pageMenu(win, params));
}

/** As janelas da app nunca saem das suas páginas: as ligações abrem no browser. */
function restrictNavigation(win) {
  win.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.on('will-frame-navigate', (e) => {
    if (e.isMainFrame || e.url.startsWith('about:srcdoc')) return;
    e.preventDefault();
    openExternal(e.url);
  });
}

function showMain() {
  if (!mainWindow) createMainWindow();
  mainWindow.show();
  mainWindow.focus();
}

function openExternal(url) {
  if (/^(https?|mailto):/i.test(url)) shell.openExternal(url);
}

/** Webmail completo numa janela da app, já com a sessão iniciada (responder, anexos, etc.). */
function openWebmail(folderId, id) {
  const win = new BrowserWindow({
    width: 1200, height: 800, title: 'SAPO Mail', webPreferences: { session: sapo, sandbox: true },
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(`${BASE}/`)) {
      return { action: 'allow', overrideBrowserWindowOptions: { webPreferences: { session: sapo, sandbox: true } } };
    }
    openExternal(url);
    return { action: 'deny' };
  });
  let route = id ? `#/messages/${folderId}/${id}` : '';
  if (id && Search.isTemporary(id) && mailbox.search) {
    // Resultado de pesquisa: abre o webmail com a mesma pesquisa.
    const { query, field, folder } = mailbox.search;
    route = `#/messages/${QUICK_SEARCH}?${new URLSearchParams({
      qs: 'quicksearch', qsearch: query, qsearchfield: field === 'people' ? 'recip' : 'all', qsearchmbox: folder,
    })}`;
  }
  const shared = mailbox;
  shared.webmailWindow(1);
  win.loadURL(`${BASE}/v7/${route}`).catch((err) => log(`webmail: ${err.message}`));
  win.on('closed', () => { shared.webmailWindow(-1); mailbox.sync(openFolder); });
}

// ---------- Anexos ----------

/** Pergunta onde guardar, vai buscar os anexos ao webmail e grava-os. `index` null: todos. */
async function saveAttachments(win, folderId, id, index) {
  const known = await mailbox.body(folderId, id);
  if (!known.ok) return known;
  const all = known.body.attachments;
  const wanted = index === null ? all.map((_, i) => i) : [index].filter((i) => all[i]);
  if (!wanted.length) return { ok: false, error: 'Esta mensagem não tem esse anexo.' };

  const lastDir = settings.downloadDir && fs.existsSync(settings.downloadDir) ? settings.downloadDir : app.getPath('downloads');
  let dir;
  let single = null;
  if (wanted.length === 1) {
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: 'Guardar anexo', buttonLabel: 'Guardar', defaultPath: path.join(lastDir, safeName(all[wanted[0]].name)),
    });
    if (canceled || !filePath) return { ok: false, cancelled: true };
    single = filePath;
    dir = path.dirname(filePath);
  } else {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: 'Guardar anexos', buttonLabel: 'Guardar aqui', defaultPath: lastDir, properties: ['openDirectory', 'createDirectory'],
    });
    if (canceled || !filePaths[0]) return { ok: false, cancelled: true };
    [dir] = filePaths;
  }
  saveSettings({ downloadDir: dir });

  // Os endereços dos anexos dependem da sessão: pede-os sempre de novo.
  const fresh = await mailbox.body(folderId, id, { fresh: true });
  if (!fresh.ok) return fresh;
  let saved = 0;
  try {
    for (const i of wanted) {
      const { name } = all[i];
      const attachment = [fresh.body.attachments[i], ...fresh.body.attachments].find((a) => a?.name === name);
      if (!attachment?.url) throw new SapoError('server', `O webmail não indicou como descarregar "${name}".`);
      const res = await client.attachment(attachment.url, name);
      const target = single || freeName(dir, safeName(name));
      await saveResponse(res, target);
      lastSaved = target;
      saved++;
    }
  } catch (err) {
    log(`anexo: ${err.code || err.name}`);
    const reason = err instanceof SapoError ? err.message : explain(err);
    if (!saved) return { ok: false, error: reason };
    return { ok: false, partial: true, error: `${saved === 1 ? 'Só 1 anexo foi guardado' : `Só ${saved} anexos foram guardados`}, de ${wanted.length}. ${reason}` };
  }
  return { ok: true, count: saved, folder: path.basename(dir), name: path.basename(lastSaved) };
}

// ---------- Avisos ----------

function notify(title, body, onClick) {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body });
  n.on('click', () => { showMain(); onClick?.(); });
  n.on('failed', (_e, error) => log(`aviso não mostrado: ${error}`));
  n.show();
  if (isMac) return;
  // A dock do Ubuntu soma os avisos pendentes ao número de mensagens não lidas, e o total ficava errado.
  notices.add(n);
  setTimeout(() => dismiss(n), NOTICE_MS);
}

const NOTICE_MS = 10_000;
const notices = new Set(); // avisos ainda na área de notificações, em Linux

function dismiss(n) {
  if (notices.delete(n)) n.close();
}

function onNewMail(messages) {
  if (settings.notifications === false) return;
  if (messages.length > 3) {
    notify('Correio', `${messages.length} mensagens novas`);
    return;
  }
  for (const m of messages) {
    notify(m.from.name || m.from.email || 'Mensagem nova', m.subject || '(sem assunto)', () => {
      mainWindow.webContents.send('open-message', FOLDER.inbox, m);
    });
  }
}

let pushTimer = null;
let saveTimer = null;
function onChange() {
  pushTimer ||= setTimeout(() => {
    pushTimer = null;
    const snapshot = mailbox.snapshot();
    for (const win of mailWindows()) win.webContents.send('state', snapshot);
    app.setBadgeCount(Number(mailbox.unread[FOLDER.inbox]) || 0);
  }, 30);
  saveTimer ||= setTimeout(saveCache, 2000);
}

function saveCache() {
  clearTimeout(saveTimer);
  saveTimer = null;
  try { writeJson(file('cache.json'), mailbox.toCache()); } catch (err) { log(`cache: ${err.message}`); }
}

function saveSettings(patch) {
  Object.assign(settings, patch);
  writeJson(file('definicoes.json'), settings);
}

// ---------- Definições ----------

let syncTimer = null;

/** Vai buscar correio de tantos em tantos minutos, conforme as definições. */
function scheduleSync() {
  clearInterval(syncTimer);
  syncTimer = setInterval(() => { if (mailbox.status !== 'login') mailbox.sync(openFolder); }, readSettings().syncMinutes * MINUTE);
}

function readSettings() {
  return {
    syncMinutes: settings.syncMinutes || SYNC_MINUTES.default, minMinutes: SYNC_MINUTES.min, maxMinutes: SYNC_MINUTES.max,
    notifications: settings.notifications !== false,
    openAtLogin: isMac ? app.getLoginItemSettings().openAtLogin : autostart.enabled(), canOpenAtLogin: true,
    user: credentials.user, loginBlock: credentials.user ? settings.loginBlock || null : null,
  };
}

function changeSettings({ syncMinutes, notifications, openAtLogin }) {
  if (Number.isFinite(syncMinutes)) {
    saveSettings({ syncMinutes: Math.min(SYNC_MINUTES.max, Math.max(SYNC_MINUTES.min, Math.round(syncMinutes))) });
    scheduleSync();
  }
  if (typeof notifications === 'boolean') saveSettings({ notifications });
  if (typeof openAtLogin === 'boolean') {
    if (isMac) app.setLoginItemSettings({ openAtLogin }); else autostart.set(openAtLogin, process.execPath);
  }
  return readSettings();
}

async function saveCredentials(user, password) {
  const name = String(user || '').trim();
  if (!name || !password) return { ...readSettings(), error: 'Preencha o utilizador e a palavra-passe.' };
  try {
    await credentials.save(name, String(password));
  } catch (err) {
    log(`credenciais não guardadas: ${err.name}`);
    return { ...readSettings(), error: `Não foi possível guardar. ${err.code ? explain(err) : err.message}` };
  }
  saveSettings({ loginBlock: null });
  if (loginWindow) loginWindow.restart(); else if (mailbox.status === 'login') onAuthNeeded();
  return readSettings();
}

function forgetCredentials() {
  credentials.forget();
  saveSettings({ loginBlock: null });
  return readSettings();
}

// ---------- Pedidos da interface ----------

function registerIpc() {
  const idList = (ids) => [].concat(ids).map(String).filter((id) => /^v?\d+$/.test(id));
  /** A janela que fez o pedido: só a principal e as de mensagens, e só a página da app dentro delas. */
  const sender = (event) => {
    const win = mailWindows().find((w) => w.webContents === event.sender);
    if (!win || event.senderFrame !== win.webContents.mainFrame) throw new Error('origem não autorizada');
    return win;
  };
  const handleIn = (channel, fn) => ipcMain.handle(channel, (event, ...args) => fn(sender(event), ...args));
  const handle = (channel, fn) => handleIn(channel, (_win, ...args) => fn(...args));

  handle('state', () => mailbox.snapshot());
  handle('sync', () => mailbox.sync(openFolder));
  handle('folder:open', (folderId, opts) => {
    openFolder = String(folderId);
    return mailbox.openFolder(openFolder, opts);
  });
  handle('folder:order', (folderId, order) => mailbox.setOrder(String(folderId), order));
  handle('search', (folderId, field, text, opts) => mailbox.find(String(folderId), field === 'people' ? 'people' : 'all', text, opts));
  handle('message:body', (folderId, id) => mailbox.body(folderId, String(id)));
  handle('message:images', (folderId, id, urls) => mailbox.images(folderId, String(id), [].concat(urls).filter((u) => typeof u === 'string').slice(0, 60)));
  handle('message:window', (folderId, id) => openReader(String(folderId), String(id)));
  handle('folder:preview', (folderId, ids) => { mailbox.preview(String(folderId), idList(ids)); });
  handleIn('attachments:save', (win, folderId, id, index) => saveAttachments(win, folderId, String(id), index === null ? null : Number(index)));
  handle('attachments:reveal', () => { if (lastSaved) shell.showItemInFolder(lastSaved); });
  handle('message:read', (folderId, ids, read) => mailbox.setRead(folderId, idList(ids), Boolean(read)));
  handleIn('message:remove', async (win, folderId, ids) => {
    const list = idList(ids);
    if (folderId === FOLDER.trash || folderId === FOLDER.spam) {
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning', buttons: ['Apagar de vez', 'Cancelar'], defaultId: 1, cancelId: 1,
        message: list.length === 1 ? 'Apagar esta mensagem de vez?' : `Apagar ${list.length} mensagens de vez?`,
        detail: 'Nesta pasta, o SAPO Mail apaga definitivamente. Não é possível recuperar.',
      });
      if (response !== 0) return { ok: false, cancelled: true };
    }
    return mailbox.remove(folderId, list);
  });
  handle('message:spam', (folderId, ids, isSpam) => mailbox.reportSpam(folderId, idList(ids), Boolean(isSpam)));
  handle('message:restore', (folderId, ids) => mailbox.restore(folderId, idList(ids)));
  handle('undo', () => mailbox.undoLast());
  // Janelas de mensagens: o que mostram e, depois de apagar ou marcar spam, fecham com aviso na principal.
  handleIn('window:message', (win) => {
    const { folder, m } = readers.get(win.webContents.id);
    return { folder, m };
  });
  handleIn('window:done', (win, text, canUndo) => {
    mainWindow?.webContents.send('toast', String(text), Boolean(canUndo));
    if (win !== mainWindow) win.destroy();
  });
  ipcMain.on('selection', (event, s) => {
    selections.set(sender(event).webContents.id, s);
    refreshMenu();
  });
  handleIn('menu:message', (win) => { Menu.buildFromTemplate(messageMenu(win)).popup({ window: win }); });
  handleIn('menu:address', (win, email) => {
    Menu.buildFromTemplate([{ label: 'Copiar endereço', click: () => clipboard.writeText(String(email)) }]).popup({ window: win });
  });
  handle('webmail:open', (folderId, id) => openWebmail(folderId, id && String(id)));
  handle('login', () => login({ show: true }));
  handle('settings:read', readSettings);
  handle('settings:change', (patch) => changeSettings(patch || {}));
  handle('credentials:save', saveCredentials);
  handle('credentials:forget', forgetCredentials);
  handle('compose:open', (original) => {
    const valid = original && /^v?\d+$/.test(String(original.id)) && ['reply', 'reply_all', 'forward'].includes(original.type);
    composer.open(valid ? { type: original.type, folder: String(original.folder), id: String(original.id) } : undefined);
  });
}

async function logout() {
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'question', buttons: ['Terminar sessão', 'Cancelar'], defaultId: 1, cancelId: 1,
    message: 'Terminar a sessão do SAPO nesta app?',
    detail: 'As mensagens e os dados de acesso guardados neste computador são removidos. No webmail nada é apagado.',
  });
  // Uma mensagem por enviar não pode ficar aberta e acabar por sair de outra conta.
  if (response !== 0 || !await composer.closeAll()) return;
  await sapo.clearStorageData();
  fs.rmSync(file('sessao.bin'), { force: true });
  for (const { win } of [...readers.values()]) win.destroy();
  unsent.clear();
  forgetCredentials();
  bodies.clear();
  createMailbox({});
  mailbox.status = 'login';
  saveCache();
  onChange();
}

// ---------- Menus ----------

let menuState = null;

const NOTHING = { count: 0, kind: '', answer: false, unread: false, attachments: 0 };
// Em Linux, Ctrl+⌫ apaga uma palavra nos campos de texto: o menu só lembra a tecla, que a janela trata.
const removeKey = isMac ? { accelerator: 'Cmd+Backspace' } : { accelerator: 'Delete', registerAccelerator: false };
const isMail = (win) => Boolean(win) && mailWindows().includes(win);

/** O menu depende da janela à frente e do que lá está selecionado; só se refaz quando isso muda. */
function refreshMenu() {
  const win = BrowserWindow.getFocusedWindow();
  const where = isMail(win) ? 'mail' : composer?.owns(win) ? 'compose' : win ? 'other' : 'none';
  const selection = (where === 'mail' && selections.get(win.webContents.id)) || NOTHING;
  const next = JSON.stringify([where, selection]);
  if (next === menuState) return;
  menuState = next;
  Menu.setApplicationMenu(buildMenu(where, selection));
}

/** Comandos sobre as mensagens selecionadas, para o menu do Mac e para o botão direito. */
function messageCommands(s, send) {
  const some = s.count > 0;
  return {
    reply: { label: 'Responder', accelerator: 'CmdOrCtrl+R', enabled: s.answer, click: send('reply') },
    replyAll: { label: 'Responder a todos', accelerator: 'Shift+CmdOrCtrl+R', enabled: s.answer, click: send('reply_all') },
    forward: { label: 'Reencaminhar', accelerator: 'Shift+CmdOrCtrl+F', enabled: s.answer, click: send('forward') },
    remove: { label: 'Apagar', ...removeKey, enabled: some, click: send('remove') },
    spam: s.kind === 'trash'
      ? { label: 'Repor na Caixa de Entrada', enabled: some, click: send('restore') }
      : { label: s.kind === 'spam' ? 'Não é spam' : 'Marcar como spam', accelerator: 'Shift+CmdOrCtrl+J', enabled: some, click: send('spam') },
    read: { label: `Marcar como ${s.unread ? 'lida' : 'não lida'}`, accelerator: isMac ? 'Shift+Cmd+U' : 'Ctrl+U', enabled: some, click: send('toggle-read') },
    save: { label: s.attachments === 1 ? 'Guardar anexo…' : 'Guardar anexos…', accelerator: 'CmdOrCtrl+S', enabled: s.attachments > 0, click: send('save-attachments') },
    webmail: { label: s.kind === 'drafts' && s.count === 1 ? 'Continuar no webmail' : 'Abrir no webmail', accelerator: 'CmdOrCtrl+O', click: send('webmail') },
  };
}

function messageMenu(win) {
  const s = selections.get(win.webContents.id) || NOTHING;
  const c = messageCommands(s, (name) => () => win.webContents.send('command', name));
  const line = { type: 'separator' };
  const open = win === mainWindow && s.count === 1 && s.kind !== 'drafts'
    ? [{ label: 'Abrir em janela própria', click: () => win.webContents.send('command', 'open') }] : [];
  return [
    ...(s.answer ? [c.reply, c.replyAll, c.forward, line] : []),
    c.read, c.spam, ...(s.attachments ? [c.save] : []), line,
    ...open, ...(s.count === 1 ? [c.webmail] : []), line, c.remove,
  ];
}

/** Botão direito dentro de uma mensagem ou num campo de texto. */
function pageMenu(win, { isEditable, editFlags, linkURL, selectionText, frame }) {
  const items = [];
  const address = /^mailto:([^?]+)/i.exec(linkURL)?.[1];
  if (isEditable) {
    items.push(
      { role: 'cut', label: 'Cortar', enabled: editFlags.canCut }, { role: 'copy', label: 'Copiar', enabled: editFlags.canCopy },
      { role: 'paste', label: 'Colar', enabled: editFlags.canPaste }, { role: 'selectAll', label: 'Selecionar tudo' },
    );
  } else {
    if (selectionText.trim()) items.push({ role: 'copy', label: 'Copiar' });
    if (address) items.push({ label: 'Copiar endereço', click: () => clipboard.writeText(decode(address)) });
    else if (/^https?:/i.test(linkURL)) {
      items.push({ label: 'Abrir ligação', click: () => openExternal(linkURL) }, { label: 'Copiar ligação', click: () => clipboard.writeText(linkURL) });
    }
    if (!items.length && frame && frame !== win.webContents.mainFrame) items.push(...messageMenu(win));
  }
  if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
}

function decode(text) {
  try { return decodeURIComponent(text); } catch { return text; }
}

function buildMenu(where, selection) {
  const front = () => BrowserWindow.getFocusedWindow();
  // Os comandos vão para a janela de correio à frente. Ao escrever uma mensagem ficam inativos: aí,
  // ⌘⌫ apaga a linha e não a mensagem selecionada na lista.
  const send = (name) => () => { if (isMail(front())) front().webContents.send('command', name); };
  const toMain = (name) => () => { showMain(); mainWindow.webContents.send('command', name); };
  /** Editar texto numa janela qualquer; nas de correio, é a página que decide se é texto ou mensagens. */
  const edit = (name, native) => () => { if (isMail(front())) send(name)(); else front()?.webContents[native](); };
  const c = messageCommands(selection, send);
  const writing = where === 'compose';
  return Menu.buildFromTemplate([
    {
      label: 'Correio',
      submenu: [
        { role: 'about', label: 'Acerca do Correio' },
        { type: 'separator' },
        { label: 'Definições…', accelerator: 'CmdOrCtrl+,', click: toMain('settings') },
        { type: 'separator' },
        { label: 'Terminar sessão do SAPO…', click: logout },
        { type: 'separator' },
        ...(isMac ? [{ role: 'hide', label: 'Ocultar Correio' }] : []),
        { role: 'quit', label: 'Sair do Correio', accelerator: 'CmdOrCtrl+Q' },
      ],
    },
    {
      label: 'Editar',
      submenu: [
        { label: 'Anular', accelerator: 'CmdOrCtrl+Z', click: edit('undo', 'undo') }, { role: 'redo', label: 'Refazer' }, { type: 'separator' },
        { role: 'cut', label: 'Cortar' }, { role: 'copy', label: 'Copiar' }, { role: 'paste', label: 'Colar' },
        { label: 'Selecionar tudo', accelerator: 'CmdOrCtrl+A', click: edit('select-all', 'selectAll') }, { type: 'separator' },
        { label: 'Procurar mensagens', accelerator: 'CmdOrCtrl+F', click: toMain('search') },
      ],
    },
    {
      label: 'Visualização',
      submenu: [
        { role: 'zoomIn', label: 'Aumentar', accelerator: 'CmdOrCtrl+Plus' },
        { role: 'zoomOut', label: 'Diminuir', accelerator: 'CmdOrCtrl+-' },
        { role: 'resetZoom', label: 'Tamanho original', accelerator: 'CmdOrCtrl+0' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: 'Ecrã completo' },
      ],
    },
    {
      label: 'Mensagem',
      submenu: [
        { label: 'Nova mensagem', accelerator: 'CmdOrCtrl+N', click: () => composer.open() },
        c.reply, c.replyAll, c.forward,
        { type: 'separator' },
        {
          label: 'Obter mensagens novas', accelerator: 'Shift+CmdOrCtrl+N',
          click: () => { if (mainWindow) mainWindow.webContents.send('command', 'sync'); else mailbox.sync(openFolder); },
        },
        { type: 'separator' },
        c.remove, c.spam, c.read,
        { type: 'separator' },
        writing ? { label: 'Guardar rascunho e fechar', accelerator: 'CmdOrCtrl+S', click: () => composer.save(front()) } : c.save,
        { ...c.webmail, enabled: where === 'mail' },
      ],
    },
    {
      label: 'Janela',
      ...(isMac ? { role: 'window' } : {}), // o macOS junta aqui a lista das janelas abertas
      submenu: [
        { label: 'Correio', accelerator: 'CmdOrCtrl+1', click: showMain },
        { role: 'minimize', label: 'Minimizar' }, { role: 'close', label: 'Fechar' },
      ],
    },
    {
      label: 'Ajuda',
      submenu: [
        { label: 'Mostrar registo de diagnóstico', click: () => { log('registo aberto'); shell.showItemInFolder(file('diagnostico.log')); } },
      ],
    },
  ]);
}

/** Ícone na barra do sistema, em Linux. Nem todos os ambientes o mostram: abrir a app de novo faz o mesmo. */
function createTray() {
  try {
    tray = new Tray(nativeImage.createFromPath(icon).resize({ width: 22, height: 22 }));
    tray.setToolTip('Correio');
    tray.on('click', showMain);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Abrir o Correio', click: showMain },
      { label: 'Nova mensagem', click: () => composer.open() },
      { type: 'separator' },
      { label: 'Sair do Correio', click: () => app.quit() },
    ]));
  } catch (err) { log(`ícone na barra: ${err.message}`); }
}

// ---------- Arranque ----------

function createMailbox(cache) {
  mailbox?.removeAllListeners();
  client = new SapoClient({ fetch: (url, init) => sapo.fetch(url, init), base: BASE, log });
  mailbox = new Mailbox(client, cache, {
    bodies, ...(dev && process.env.CORREIO_PREFETCH_MS ? { prefetchDelay: Number(process.env.CORREIO_PREFETCH_MS) } : {}),
  });
  mailbox.on('change', onChange);
  mailbox.on('new-mail', onNewMail);
  mailbox.on('auth', onAuthNeeded);
  mailbox.on('online', () => mailbox.sync(openFolder));
  mailbox.on('change', () => {
    if (mailbox.status !== 'ok') return;
    if (!settings.loggedInOnce) saveSettings({ loggedInOnce: true });
    if (!recovered) {
      recovered = true;
      composer.recover().catch((err) => log(`por enviar: ${err.name}`));
    }
  });
}

async function start() {
  settings = readJson(file('definicoes.json'), {});
  if (dev && process.env.CORREIO_BASE) cipher.allowPlainText(); // testes sem porta-chaves
  sapo = session.fromPartition('persist:sapo');
  // O webmail só aceita os seus próprios pedidos; estes cabeçalhos são os que ele envia.
  sapo.webRequest.onBeforeSendHeaders({ urls: [`${BASE}/v7/services.php/*`, `${BASE}/v7/webmail.php*`] }, (d, cb) => {
    cb({ requestHeaders: { ...d.requestHeaders, Referer: `${BASE}/v7/`, Origin: BASE } });
  });
  sapo.setPermissionRequestHandler((_wc, _permission, cb) => cb(false));
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, cb) => cb(false));
  bodies = new BodyStore(file('mensagens'));
  await restoreSessionCookies();
  credentials = new Credentials(file('acesso.bin'));
  await credentials.load();
  unsent = new Unsent(file('por-enviar'), cipher);
  createMailbox(readJson(file('cache.json'), {}));
  composer = createComposer({
    mailbox: () => mailbox, renewSession, restrictNavigation, log, unsent,
    onDone: (text) => mainWindow?.webContents.send('toast', text),
  });
  registerIpc();
  app.on('browser-window-focus', refreshMenu);
  app.on('browser-window-focus', () => notices.forEach(dismiss));
  // Em Linux, abrir um menu pode tirar o foco à janela, e refazê-lo nessa altura fechava-o.
  if (isMac) app.on('browser-window-blur', refreshMenu);
  refreshMenu();
  createMainWindow();
  if (!isMac) createTray();
  log(`arranque ${app.getVersion()} ${process.platform}/${process.arch}`);
  mailbox.sync(openFolder);
  scheduleSync();
  setInterval(() => mailbox.keepAlive(), KEEP_ALIVE_MINUTES * MINUTE);
  powerMonitor.on('resume', () => setTimeout(() => mailbox.sync(openFolder), 5000));
}

/** Antes de sair: trata das mensagens por enviar, acaba os pedidos em curso e guarda a sessão. */
async function quit() {
  askingToQuit = true;
  const closed = await composer.closeAll().finally(() => { askingToQuit = false; });
  if (!closed) return;
  quitting = true;
  const finish = Promise.all([mailbox.chain, saveSessionCookies().catch(() => {})]);
  await Promise.race([finish, new Promise((r) => setTimeout(r, 8000))]);
  saveCache();
  app.quit();
}

// Em ambientes que o Chromium não conhece (i3, Sway…), experimenta na mesma o porta-chaves habitual.
if (process.platform === 'linux' && !app.commandLine.hasSwitch('password-store')
  && !/gnome|unity|cinnamon|pantheon|xfce|deepin|ukui|kde/i.test(process.env.XDG_CURRENT_DESKTOP || '')) {
  app.commandLine.appendSwitch('password-store', 'gnome-libsecret');
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showMain);
  app.on('activate', showMain);
  app.on('window-all-closed', () => {}); // só se sai pelo menu
  app.on('before-quit', (e) => {
    if (quitting || !mailbox) return;
    e.preventDefault();
    if (!askingToQuit) quit();
  });
  app.whenReady().then(start);
}

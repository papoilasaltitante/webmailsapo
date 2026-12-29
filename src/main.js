'use strict';
const {
  app, BrowserWindow, Menu, Notification, dialog, ipcMain, powerMonitor, safeStorage, session, shell,
} = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { SapoClient, SapoError, FOLDER, QUICK_SEARCH } = require('./sapo-client');
const { Mailbox } = require('./mailbox');
const { Search } = require('./search');
const { createComposer } = require('./compose-window');
const { Credentials, AutoLogin } = require('./auto-login');
const {
  readJson, writeJson, writeFile, BodyStore, safeName, freeName, saveResponse,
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
let quitting = false;
let askingToQuit = false;
let settings = {};
let renewing = null;
let lastSaved = null;   // último anexo gravado, para mostrar no Finder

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
// guardam-se cifrados com o Porta-chaves do macOS.

async function saveSessionCookies() {
  if (!await safeStorage.isAsyncEncryptionAvailable()) return;
  const cookies = (await sapo.cookies.get({})).filter((c) => c.session);
  writeFile(file('sessao.bin'), await safeStorage.encryptStringAsync(JSON.stringify(cookies)));
}

async function restoreSessionCookies() {
  if (!fs.existsSync(file('sessao.bin'))) return;
  try {
    const { result } = await safeStorage.decryptStringAsync(fs.readFileSync(file('sessao.bin')));
    const cookies = JSON.parse(result);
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
    title: 'Correio', titleBarStyle: 'hiddenInset', backgroundColor: '#ffffff',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), sandbox: true, contextIsolation: true },
    ...(settings.bounds || {}),
  });
  mainWindow.loadFile(path.join(__dirname, 'ui', 'index.html'));
  restrictNavigation(mainWindow);
  // No Mac, fechar a janela não termina a app: continua a verificar o correio.
  mainWindow.on('close', (e) => {
    saveSettings({ bounds: mainWindow.getNormalBounds() });
    if (isMac && !quitting) { e.preventDefault(); mainWindow.hide(); }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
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
async function saveAttachments(folderId, id, index) {
  const known = await mailbox.body(folderId, id);
  if (!known.ok) return known;
  const all = known.body.attachments;
  const wanted = index === null ? all.map((_, i) => i) : [index].filter((i) => all[i]);
  if (!wanted.length) return { ok: false, error: 'Esta mensagem não tem esse anexo.' };

  const lastDir = settings.downloadDir && fs.existsSync(settings.downloadDir) ? settings.downloadDir : app.getPath('downloads');
  let dir;
  let single = null;
  if (wanted.length === 1) {
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: 'Guardar anexo', buttonLabel: 'Guardar', defaultPath: path.join(lastDir, safeName(all[wanted[0]].name)),
    });
    if (canceled || !filePath) return { ok: false, cancelled: true };
    single = filePath;
    dir = path.dirname(filePath);
  } else {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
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
    const reason = err instanceof SapoError ? err.message : `Não foi possível gravar o ficheiro (${err.message}).`;
    return { ok: false, error: saved ? `Só ${saved} de ${wanted.length} anexos foram guardados. ${reason}` : reason };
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
}

function onNewMail(messages) {
  if (settings.notifications === false) return;
  if (messages.length > 3) {
    notify('Correio', `${messages.length} mensagens novas`);
    return;
  }
  for (const m of messages) {
    notify(m.from.name || m.from.email || 'Mensagem nova', m.subject || '(sem assunto)', () => {
      mainWindow.webContents.send('open-message', FOLDER.inbox, m.id);
    });
  }
}

let pushTimer = null;
let saveTimer = null;
function onChange() {
  pushTimer ||= setTimeout(() => {
    pushTimer = null;
    mainWindow?.webContents.send('state', mailbox.snapshot());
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
    openAtLogin: isMac && app.getLoginItemSettings().openAtLogin, canOpenAtLogin: isMac,
    user: credentials.user, loginBlock: credentials.user ? settings.loginBlock || null : null,
  };
}

function changeSettings({ syncMinutes, notifications, openAtLogin }) {
  if (Number.isFinite(syncMinutes)) {
    saveSettings({ syncMinutes: Math.min(SYNC_MINUTES.max, Math.max(SYNC_MINUTES.min, Math.round(syncMinutes))) });
    scheduleSync();
  }
  if (typeof notifications === 'boolean') saveSettings({ notifications });
  if (typeof openAtLogin === 'boolean' && isMac) app.setLoginItemSettings({ openAtLogin });
  return readSettings();
}

async function saveCredentials(user, password) {
  const name = String(user || '').trim();
  if (!name || !password) return { ...readSettings(), error: 'Preencha o utilizador e a palavra-passe.' };
  try {
    await credentials.save(name, String(password));
  } catch (err) {
    log(`credenciais não guardadas: ${err.name}`);
    return { ...readSettings(), error: `Não foi possível guardar. ${err.message}` };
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
  const handle = (channel, fn) => ipcMain.handle(channel, (event, ...args) => {
    if (event.senderFrame !== mainWindow?.webContents.mainFrame) throw new Error('origem não autorizada');
    return fn(...args);
  });

  handle('state', () => mailbox.snapshot());
  handle('sync', () => mailbox.sync(openFolder));
  handle('folder:open', (folderId, opts) => {
    openFolder = String(folderId);
    return mailbox.openFolder(openFolder, opts);
  });
  handle('folder:order', (folderId, order) => mailbox.setOrder(String(folderId), order));
  handle('search', (folderId, field, text, opts) => mailbox.find(String(folderId), field === 'people' ? 'people' : 'all', text, opts));
  handle('message:body', (folderId, id) => mailbox.body(folderId, String(id)));
  handle('attachments:save', (folderId, id, index) => saveAttachments(folderId, String(id), index === null ? null : Number(index)));
  handle('attachments:reveal', () => { if (lastSaved) shell.showItemInFolder(lastSaved); });
  handle('message:read', (folderId, ids, read) => mailbox.setRead(folderId, idList(ids), Boolean(read)));
  handle('message:remove', async (folderId, ids) => {
    const list = idList(ids);
    if (folderId === FOLDER.trash || folderId === FOLDER.spam) {
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'warning', buttons: ['Apagar de vez', 'Cancelar'], defaultId: 1, cancelId: 1,
        message: list.length === 1 ? 'Apagar esta mensagem de vez?' : `Apagar ${list.length} mensagens de vez?`,
        detail: 'Nesta pasta, o SAPO Mail apaga definitivamente. Não é possível recuperar.',
      });
      if (response !== 0) return { ok: false, cancelled: true };
    }
    return mailbox.remove(folderId, list);
  });
  handle('message:spam', (folderId, ids, isSpam) => mailbox.reportSpam(folderId, idList(ids), Boolean(isSpam)));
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
    type: 'question', buttons: ['Terminar sessão', 'Cancelar'], defaultId: 0, cancelId: 1,
    message: 'Terminar a sessão do SAPO nesta app?',
    detail: 'As mensagens e os dados de acesso guardados neste Mac são removidos. No webmail nada é apagado.',
  });
  // Uma mensagem por enviar não pode ficar aberta e acabar por sair de outra conta.
  if (response !== 0 || !await composer.closeAll()) return;
  await sapo.clearStorageData();
  fs.rmSync(file('sessao.bin'), { force: true });
  forgetCredentials();
  bodies.clear();
  createMailbox({});
  mailbox.status = 'login';
  saveCache();
  onChange();
}

// ---------- Menus ----------

function buildMenu() {
  // Os atalhos só mexem nas mensagens quando a janela principal está à frente: ao escrever uma
  // mensagem, ⌘⌫ apaga a linha e não a mensagem selecionada.
  const send = (name) => () => {
    const focused = BrowserWindow.getFocusedWindow();
    if (focused && focused === mainWindow) mainWindow.webContents.send('command', name);
    else if (!focused) showMain();
  };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: 'Correio',
      submenu: [
        { role: 'about', label: 'Acerca do Correio' },
        { type: 'separator' },
        {
          label: 'Definições…', accelerator: 'CmdOrCtrl+,',
          click: () => { showMain(); mainWindow.webContents.send('command', 'settings'); },
        },
        { type: 'separator' },
        { label: 'Terminar sessão do SAPO…', click: logout },
        { type: 'separator' },
        { role: 'hide', label: 'Ocultar Correio' },
        { role: 'quit', label: 'Sair do Correio' },
      ],
    },
    {
      label: 'Editar',
      submenu: [
        { role: 'undo', label: 'Desfazer' }, { role: 'redo', label: 'Refazer' }, { type: 'separator' },
        { role: 'cut', label: 'Cortar' }, { role: 'copy', label: 'Copiar' }, { role: 'paste', label: 'Colar' },
        { role: 'selectAll', label: 'Selecionar tudo' }, { type: 'separator' },
        { label: 'Procurar mensagens', accelerator: 'CmdOrCtrl+F', click: send('search') },
      ],
    },
    {
      label: 'Mensagem',
      submenu: [
        { label: 'Nova mensagem', accelerator: 'CmdOrCtrl+N', click: () => composer.open() },
        { label: 'Responder', accelerator: 'CmdOrCtrl+R', click: send('reply') },
        { label: 'Responder a todos', accelerator: 'Shift+CmdOrCtrl+R', click: send('reply_all') },
        { label: 'Reencaminhar', accelerator: 'Shift+CmdOrCtrl+F', click: send('forward') },
        { type: 'separator' },
        { label: 'Obter mensagens novas', accelerator: 'Shift+CmdOrCtrl+N', click: () => mailbox.sync(openFolder) },
        { type: 'separator' },
        { label: 'Apagar', accelerator: 'CmdOrCtrl+Backspace', click: send('remove') },
        { label: 'Marcar como spam / não é spam', accelerator: 'Shift+CmdOrCtrl+J', click: send('spam') },
        { label: 'Marcar como lida / não lida', accelerator: 'Shift+CmdOrCtrl+U', click: send('toggle-read') },
        { type: 'separator' },
        { label: 'Guardar anexos…', accelerator: 'CmdOrCtrl+S', click: send('save-attachments') },
        { label: 'Abrir no webmail', accelerator: 'CmdOrCtrl+O', click: send('webmail') },
      ],
    },
    {
      label: 'Janela',
      submenu: [
        { label: 'Correio', accelerator: 'CmdOrCtrl+1', click: showMain },
        { role: 'minimize', label: 'Minimizar' }, { role: 'close', label: 'Fechar' },
        { role: 'togglefullscreen', label: 'Ecrã completo' },
      ],
    },
    {
      label: 'Ajuda',
      submenu: [
        { label: 'Mostrar registo de diagnóstico', click: () => { log('registo aberto'); shell.showItemInFolder(file('diagnostico.log')); } },
      ],
    },
  ]));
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
  mailbox.on('change', () => {
    if (mailbox.status === 'ok' && !settings.loggedInOnce) saveSettings({ loggedInOnce: true });
  });
}

async function start() {
  settings = readJson(file('definicoes.json'), {});
  if (dev && process.env.CORREIO_BASE) safeStorage.setUsePlainTextEncryption(true); // testes sem porta-chaves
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
  createMailbox(readJson(file('cache.json'), {}));
  composer = createComposer({
    mailbox: () => mailbox, renewSession, restrictNavigation, log,
    onDone: (text) => mainWindow?.webContents.send('toast', text),
  });
  registerIpc();
  buildMenu();
  createMainWindow();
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

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showMain);
  app.on('activate', showMain);
  app.on('window-all-closed', () => { if (!isMac) app.quit(); });
  app.on('before-quit', (e) => {
    if (quitting || !mailbox) return;
    e.preventDefault();
    if (!askingToQuit) quit();
  });
  app.whenReady().then(start);
}

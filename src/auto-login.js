'use strict';
// Utilizador e palavra-passe guardados nas Definições, e o seu uso na página de login do SAPO.
const { safeStorage } = require('electron');
const fs = require('node:fs');
const { writeFile } = require('./storage');

/**
 * Os dados ficam cifrados com uma chave que só existe no Porta-chaves do macOS. Se a cifra não
 * estiver disponível não se guarda nada: nunca ficam legíveis no disco nem passam pela interface.
 */
class Credentials {
  constructor(file) {
    this.file = file;
    this.user = null; // a palavra-passe só é decifrada no momento de entrar
    this.version = 0; // muda quando os dados mudam
  }

  async load() {
    this.user = (await this.read())?.user || null;
  }

  async read() {
    if (!fs.existsSync(this.file)) return null;
    try {
      const { result } = await safeStorage.decryptStringAsync(fs.readFileSync(this.file));
      const { user, password } = JSON.parse(result);
      return user && password ? { user, password } : null;
    } catch { return null; }
  }

  async save(user, password) {
    if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error('O Porta-chaves do macOS não está disponível.');
    writeFile(this.file, await safeStorage.encryptStringAsync(JSON.stringify({ user, password })));
    this.user = user;
    this.version += 1;
  }

  forget() {
    fs.rmSync(this.file, { force: true });
    this.user = null;
    this.version += 1;
  }
}

const WORLD = 1001; // isolado dos scripts da página

/** Corre dentro da página de login. Sem `fill`, só diz que campos estão à vista. */
function inPage(origin, fill) {
  if (window.top !== window || window.location.origin !== origin) return null;
  const visible = (el) => el.offsetParent !== null && !el.disabled && !el.readOnly;
  const find = (selector) => [...document.querySelectorAll(selector)].find(visible);
  const user = find('input[name="username"], input[autocomplete="username"]');
  const password = find('input[type="password"]');
  if (!fill) {
    return {
      user: Boolean(user), password: Boolean(password), used: Boolean(window.correioUsed),
      extra: Boolean(find('input[id*="captcha" i], input[name*="captcha" i], input[autocomplete="one-time-code"], input[id*="otp" i], input[name*="otp" i]')),
    };
  }
  window.correioUsed = true;
  const type = (el, value) => {
    el.focus();
    el.value = value;
    for (const name of ['input', 'keyup', 'change']) el.dispatchEvent(new Event(name, { bubbles: true }));
  };
  if (user && fill.user) type(user, fill.user);
  if (password && fill.password) type(password, fill.password);
  const { form } = password || user;
  const button = form.querySelector('button[type="submit"], input[type="submit"], button:not([type])');
  setTimeout(() => {
    if (!button) { form.requestSubmit(); return; }
    button.disabled = false;
    button.click();
  }, 150);
  return true;
}

/**
 * Uma tentativa de entrar. Cada campo é enviado no máximo uma vez: insistir com dados recusados
 * podia bloquear a conta.
 */
class AutoLogin {
  /** @param {{ credentials: Credentials, origin: string, blocked: () => boolean, block: (why: 'rejected'|'extra') => void, log: Function }} deps */
  constructor(deps) {
    Object.assign(this, deps);
    this.sent = { user: false, password: false };
    this.over = false;
    this.version = this.credentials.version;
    this.queue = Promise.resolve();
  }

  /** Chamar sempre que a página acaba de carregar. true se escreveu e está à espera do SAPO. */
  step(webContents) {
    // Um de cada vez: a página pode avisar duas vezes seguidas que carregou.
    this.queue = this.queue.then(() => this.#step(webContents));
    return this.queue;
  }

  /** Os dados foram trocados nas Definições: esta tentativa já não diz nada sobre os novos. */
  #stale() { return this.version !== this.credentials.version; }

  async #step(webContents) {
    if (this.over || !this.credentials.user || this.#stale() || this.blocked()) return false;
    const page = await this.#run(webContents);
    if (!page || this.#stale()) return false;
    if (page.used) return true;
    if (page.extra) return this.#stop('extra');
    const field = page.password ? 'password' : page.user ? 'user' : null;
    if (!field) return false;
    if (this.sent[field]) return this.#stop('rejected');
    const saved = await this.credentials.read();
    if (!saved || this.#stale()) return false;
    this.sent[field] = true;
    // No primeiro passo a página só pede o utilizador; a palavra-passe só vai quando é pedida.
    await this.#run(webContents, field === 'password' ? saved : { user: saved.user });
    this.log(`login automático: ${field === 'password' ? 'palavra-passe' : 'utilizador'} enviado`);
    return true;
  }

  #stop(why) {
    this.over = true;
    this.log(`login automático parado: ${why}`);
    this.block(why);
    return false;
  }

  async #run(webContents, fill = null) {
    const code = `(${inPage})(${JSON.stringify(this.origin)}, ${JSON.stringify(fill)})`;
    return webContents.executeJavaScriptInIsolatedWorld(WORLD, [{ code }]).catch(() => null);
  }
}

module.exports = { Credentials, AutoLogin };

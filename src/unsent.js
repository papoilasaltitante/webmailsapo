'use strict';
// Cópia local do que se está a escrever, para não se perder se a app ou o Mac forem abaixo.
// Vai sempre cifrada: sem cifra disponível, não se guarda nada.
const fs = require('node:fs');
const path = require('node:path');
const { writeFile } = require('./storage');

class Unsent {
  /** @param {{ encrypt: (text: string) => Promise<Buffer>, decrypt: (data: Buffer) => Promise<string> }} cipher */
  constructor(dir, cipher) {
    this.dir = dir;
    this.cipher = cipher;
    this.latest = new Map(); // id -> número da última gravação pedida
  }

  #file(id) { return path.join(this.dir, `${id}.bin`); }

  /** Só a gravação mais recente chega ao disco, e nenhuma depois de remove(). */
  async save(id, message) {
    const turn = (this.latest.get(id) || 0) + 1;
    this.latest.set(id, turn);
    const data = await this.cipher.encrypt(JSON.stringify(message));
    if (this.latest.get(id) !== turn) return;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeFile(this.#file(id), data);
  }

  remove(id) {
    this.latest.set(id, (this.latest.get(id) || 0) + 1);
    fs.rmSync(this.#file(id), { force: true });
  }

  /** O que ficou por enviar da última vez: [{ id, message }]. */
  async all() {
    const names = fs.existsSync(this.dir) ? fs.readdirSync(this.dir).filter((n) => /^[\w-]+\.bin$/.test(n)) : [];
    const out = [];
    for (const name of names) {
      try {
        out.push({ id: name.slice(0, -4), message: JSON.parse(await this.cipher.decrypt(fs.readFileSync(path.join(this.dir, name)))) });
      } catch { /* ilegível, por exemplo porque a chave mudou: fica no disco, mas não se abre */ }
    }
    return out;
  }

  clear() { fs.rmSync(this.dir, { recursive: true, force: true }); }
}

module.exports = { Unsent };

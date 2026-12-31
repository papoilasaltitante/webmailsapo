'use strict';
// Ficheiros locais em ~/Library/Application Support/Correio (só legíveis pelo utilizador).
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeFile(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const writeJson = (file, value) => writeFile(file, JSON.stringify(value));

/** Corpos das mensagens, um ficheiro por mensagem. */
class BodyStore {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  #file(key) { return path.join(this.dir, `${encodeURIComponent(key)}.json`); }
  get(key) { return readJson(this.#file(key), undefined); }
  set(key, body) { writeJson(this.#file(key), body); }
  delete(key) { fs.rmSync(this.#file(key), { force: true }); }
  clear() {
    fs.rmSync(this.dir, { recursive: true, force: true });
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }
}

/** Nome de ficheiro seguro a partir do nome do anexo, que é escolhido por quem enviou a mensagem. */
function safeName(name, fallback = 'anexo') {
  const clean = String(name || '')
    .replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[/\\:]/g, '-').replace(/^[.\s]+/, '').trim();
  if (clean.length <= 180) return clean || fallback;
  const ext = path.extname(clean).slice(0, 20);
  return clean.slice(0, 180 - ext.length) + ext;
}

/** "fatura.pdf" -> "fatura (2).pdf" se já existir. */
function freeName(dir, name) {
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  let candidate = path.join(dir, name);
  for (let n = 2; fs.existsSync(candidate); n++) candidate = path.join(dir, `${base} (${n})${ext}`);
  return candidate;
}

/** Grava a resposta em disco; o ficheiro só aparece com o nome final quando está completo. */
async function saveResponse(res, target) {
  const part = `${target}.transferencia`;
  try {
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(part));
    const expected = Number(res.headers.get('content-length'));
    if (expected && !res.headers.get('content-encoding') && fs.statSync(part).size !== expected) {
      throw new Error('transferência incompleta');
    }
    fs.renameSync(part, target);
  } catch (err) {
    fs.rmSync(part, { force: true });
    throw err;
  }
}

/** Os erros do sistema vêm em inglês: diz em português o que se pode resolver. */
function explain(err) {
  return {
    ENOSPC: 'Não há espaço livre no disco.',
    EDQUOT: 'Não há espaço livre no disco.',
    EACCES: 'A app não tem permissão para escrever nessa pasta. Escolha outra.',
    EPERM: 'A app não tem permissão para escrever nessa pasta. Escolha outra.',
    EROFS: 'Esse disco só permite leitura. Escolha outra pasta.',
    ENOENT: 'A pasta ou o ficheiro já não existe.',
    ENAMETOOLONG: 'O nome do ficheiro é demasiado comprido.',
    EIO: 'O disco deu um erro.',
  }[err.code] || (/incompleta/.test(err.message) ? 'A transferência ficou a meio. Tente de novo.' : 'Ocorreu um erro inesperado. Tente de novo.');
}

module.exports = {
  readJson, writeJson, writeFile, BodyStore, safeName, freeName, saveResponse, explain,
};

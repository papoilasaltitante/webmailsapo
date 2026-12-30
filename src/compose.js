'use strict';
// Transforma o que se escreve na janela "Nova mensagem" no que o webmail espera receber.
const fs = require('node:fs');
const path = require('node:path');

// Limites do próprio webmail.
const MAX_FILES = 40;
const MAX_BYTES = 20_000_000;
const MAX_RECIPIENTS = 150;

// A mesma regra do webmail, mas exige um ponto no domínio para apanhar endereços incompletos.
const EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

const TYPES = {
  pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', html: 'text/html', ics: 'text/calendar', zip: 'application/zip',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'video/mp4', mov: 'video/quicktime',
  doc: 'application/msword', xls: 'application/vnd.ms-excel', ppt: 'application/vnd.ms-powerpoint',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
const mimeType = (name) => TYPES[path.extname(name).slice(1).toLowerCase()] || 'application/octet-stream';

/** 'Ana <ana@x.pt>, rui@x.pt' -> { emails: ['ana@x.pt', 'rui@x.pt'], invalid: [] } */
function parseRecipients(text) {
  const emails = new Map();
  const invalid = [];
  for (const raw of String(text || '').match(/(?:"[^"]*"|<[^>]*>|[^,;\n"<]|["<])+/g) || []) {
    const entry = raw.trim();
    if (!entry) continue;
    const inside = /<([^<>]*)>$/.exec(entry);
    // Endereços colados só com espaços entre eles também contam.
    const words = entry.split(/\s+/);
    const found = inside ? [inside[1].trim()] : words.every((w) => w.includes('@')) ? words : [entry];
    for (const email of found) {
      if (EMAIL.test(email)) emails.set(email.toLowerCase(), email); else invalid.push(email || entry);
    }
  }
  return { emails: [...emails.values()], invalid };
}

const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** O webmail envia sempre em HTML: uma linha por <div>, com os espaços repetidos preservados. */
function toHtml(text, signature = '') {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n').map((line) => {
    const html = escapeHtml(line).replace(/\t/g, '    ').replace(/^ | (?= )/g, '&nbsp;');
    return `<div>${html || '<br>'}</div>`;
  });
  return lines.join('') + (signature ? `<div><br></div><div id="sig-001">${signature}</div>` : '');
}

/** Junta a mensagem original por baixo do que se escreveu. */
const withQuote = (html, quote) => (quote ? `${html}<div><br></div>${quote}` : html);

/** [{ name, email }] -> 'Ana <ana@x.pt>, rui@x.pt' */
const formatPeople = (people) => people.map(({ name, email }) => (name && !/[,;"<>@]/.test(name) ? `${name} <${email}>` : email)).join(', ');

/**
 * Valida e converte. `draft` aceita uma mensagem sem destinatários.
 * @returns {{ error: string, field?: string, value?: string } | { message: object }} `field` e
 *   `value` dizem em que campo está o problema e o que lá está errado
 */
function buildMessage(input, { files = [], maxRecipients = MAX_RECIPIENTS, draft = false } = {}) {
  const out = {};
  for (const field of ['to', 'cc', 'bcc']) {
    const { emails, invalid } = parseRecipients(input[field]);
    if (invalid.length) return { error: `O endereço "${invalid[0]}" não é válido.`, field, value: invalid[0] };
    out[field] = emails;
  }
  const count = out.to.length + out.cc.length + out.bcc.length;
  if (!count && !draft) return { error: 'Indique pelo menos um destinatário.', field: 'to' };
  if (count >= maxRecipients) return { field: 'to', error: `O SAPO Mail não aceita ${maxRecipients} ou mais destinatários por mensagem.` };
  const problem = checkFiles(files);
  if (problem) return { error: problem };
  return {
    message: {
      ...out, from: input.from || null, subject: String(input.subject || '').replace(/\s+/g, ' ').trim(),
      html: toHtml(input.text, input.signature), files,
    },
  };
}

function checkFiles(files) {
  if (files.length > MAX_FILES) return `O SAPO Mail só aceita ${MAX_FILES} anexos por mensagem.`;
  if (files.reduce((sum, f) => sum + f.size, 0) > MAX_BYTES) return 'Os anexos passam o limite de 20 MB do SAPO Mail.';
  return null;
}

/** Dados de um ficheiro escolhido para anexar. O conteúdo só é lido na altura de enviar. */
function describeFile(file) {
  const name = path.basename(file);
  let stat;
  try { stat = fs.statSync(file); } catch { return { error: `O ficheiro "${name}" já não está onde estava.` }; }
  if (!stat.isFile()) return { error: `"${name}" é uma pasta. Comprima-a primeiro para a poder anexar.` };
  // O macOS separa os acentos nos nomes de ficheiro; junta-os para se lerem bem noutros sistemas.
  return { path: file, name: name.normalize('NFC'), size: stat.size, type: mimeType(name) };
}

module.exports = { parseRecipients, formatPeople, withQuote, mimeType, toHtml, buildMessage, checkFiles, describeFile, EMAIL };

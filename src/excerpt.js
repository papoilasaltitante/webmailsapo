'use strict';
// Tira do corpo de um e-mail um excerto curto, em texto simples, para a lista de mensagens.
const { Parser } = require('htmlparser2');

const SKIP = new Set(['script', 'style', 'head', 'title', 'noscript', 'template', 'object', 'svg', 'select', 'button']);
const BLOCK = new Set(['p', 'div', 'table', 'tr', 'ul', 'ol', 'blockquote', 'section', 'article', 'header',
  'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'hr', 'center', 'td', 'th', 'dl', 'dt', 'dd']);
// Avisos que o webmail acrescenta à mensagem ("imagens bloqueadas", etc.).
const NOTICE = /\b(mimeStatus|mimePartInfo|mimeHeader)/i;
const HIDDEN = /display\s*:\s*none|visibility\s*:\s*hidden|mso-hide\s*:\s*all|font-size\s*:\s*0(px|pt|em)?\s*(;|!|$)/i;
const INVISIBLE = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g;

function toParagraphs(html, parts = []) {
  const byId = new Map(parts.map((p) => [String(p.id), p.html]));
  const used = new Set();
  const paragraphs = [];
  let buf = '';
  let breaks = 0;

  const flush = () => {
    const text = buf
      .replace(INVISIBLE, '')
      .split('\n').map((l) => l.replace(/[^\S\n]+/g, ' ').trim()).filter(Boolean).join('\n');
    if (text) paragraphs.push(text);
    buf = '';
    breaks = 0;
  };

  const walk = (source) => {
    let skip = 0; // profundidade dentro de um elemento a ignorar
    let pre = 0;
    const parser = new Parser({
      onopentag(name, attrs) {
        if (skip) { skip++; return; }
        if (name === 'iframe') {
          const id = String(attrs.id || '');
          if (byId.has(id) && !used.has(id)) { used.add(id); flush(); walk(byId.get(id)); flush(); }
          skip = 1;
          return;
        }
        if (SKIP.has(name) || 'hidden' in attrs || HIDDEN.test(attrs.style || '') || NOTICE.test(attrs.class || '')) {
          skip = 1; // o parser também fecha elementos vazios (img, input), por isso a conta bate certo
          return;
        }
        if (name === 'br') { if (++breaks >= 2) flush(); else buf += '\n'; return; }
        if (name === 'pre') pre++;
        if (name === 'li') { buf += '\n• '; breaks = 0; } else if (BLOCK.has(name)) flush();
      },
      ontext(text) {
        if (skip) return;
        if (pre) {
          text.split(/\n[^\S\n]*\n/).forEach((chunk, i) => { if (i) flush(); buf += chunk; });
          return;
        }
        if (text.trim()) breaks = 0;
        buf += text.replace(/\s+/g, ' ');
      },
      onclosetag(name) {
        if (skip) { skip--; return; }
        if (name === 'pre') pre--;
        if (BLOCK.has(name)) flush();
      },
    }, { decodeEntities: true, lowerCaseTags: true });
    parser.write(source);
    parser.end();
  };

  walk(html);
  flush();
  for (const p of parts) if (!used.has(String(p.id))) { walk(p.html); flush(); }
  return paragraphs;
}

/** Início do texto da mensagem, numa só linha. */
function snippet(html, parts, max = 220) {
  let out = '';
  for (const p of toParagraphs(html, parts)) {
    out += `${out ? ' ' : ''}${p.replace(/\n/g, ' ')}`;
    if (out.length > max) return `${out.slice(0, max).replace(/\s+\S*$/, '')}…`;
  }
  return out;
}

module.exports = { snippet, toParagraphs };

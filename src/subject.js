'use strict';
const { decodeHTMLStrict } = require('entities');

/**
 * Há remetentes que enviam o assunto com códigos de HTML, às vezes codificados duas vezes
 * ("C&amp;eacute;sar"). É sempre mostrado como texto simples, nunca como HTML.
 */
function readable(subject) {
  let text = String(subject || '');
  for (let i = 0; i < 3 && text.includes('&'); i++) text = decodeHTMLStrict(text);
  return text.replace(/\u00A0/g, ' ');
}

module.exports = { readable };

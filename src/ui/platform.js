'use strict';
// O que muda entre o Mac e o Linux na interface. Carregado antes do script de cada página.
const isMac = (window.correio || window.composer).platform === 'darwin';
document.documentElement.classList.toggle('mac', isMac);

/** Atalhos escritos à maneira do sistema: "Responder (⇧⌘R)" → "Responder (Ctrl+Shift+R)". */
function keys(text) {
  if (isMac) return text;
  return text.replace('⇧⌘U', 'Ctrl+U').replace('⇧⌘', 'Ctrl+Shift+').replace('⌘', 'Ctrl+').replace('⌫', 'Delete').replace('↩', 'Enter');
}
for (const el of document.querySelectorAll('[title]')) el.title = keys(el.title);

const words = isMac
  ? { here: 'neste Mac', reveal: 'Mostrar no Finder', keychain: 'o Porta-chaves do macOS', startup: 'Abrir ao iniciar o Mac' }
  : { here: 'neste computador', reveal: 'Mostrar na pasta', keychain: 'o porta-chaves do sistema', startup: 'Abrir ao iniciar a sessão' };

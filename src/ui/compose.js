'use strict';
const $ = (id) => document.getElementById(id);
const api = window.composer;

let identities = [];
let identity = null;
let contacts = [];
let options = [];   // sugestões à vista: { email, name }
let choice = 0;
let doubt = false;  // não se sabe se a última tentativa seguiu: o aviso fica à vista

// ---------- Conteúdo ----------

function content() {
  return {
    to: $('to').value, cc: $('cc').value, bcc: $('bcc').value, subject: $('subject').value, text: $('text').value,
    from: identity && { index: identity.index, email: identity.email },
    signature: $('use-signature').checked ? identity?.signature || '' : '', quoted: $('use-quote').checked,
  };
}

function setIdentity(next) {
  // O webmail junta em Bcc os endereços definidos em cada identidade.
  const auto = (i) => (i?.bcc || []).join(', ');
  if ($('bcc').value.trim() === auto(identity)) $('bcc').value = auto(next);
  if ($('bcc').value) showCc();
  identity = next;
  $('signature').hidden = !next?.signature;
  if (next?.signature) {
    const frame = $('signature-preview');
    frame.onload = () => { frame.style.height = `${Math.min(140, frame.contentDocument.documentElement.scrollHeight)}px`; };
    frame.srcdoc = `<style>body{margin:8px;font:13px -apple-system,system-ui,sans-serif}</style>${next.signature}`;
  }
}

/**
 * Mostra a citação tal como vai seguir, sem scripts. As imagens remotas não carregam aqui, para
 * não avisar o remetente original.
 */
function showQuote(html) {
  $('quote').hidden = !html;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('script, iframe, frame, object, embed, link, meta, base').forEach((n) => n.remove());
  $('quote-preview').srcdoc = `<!DOCTYPE html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<style>body{margin:10px 12px;font:13px/1.5 -apple-system,system-ui,sans-serif;overflow-wrap:anywhere}blockquote{margin:0 0 0 8px;padding-left:10px;border-left:2px solid #ccc}</style>${doc.body.innerHTML}`;
}

/** Resposta ou reencaminhamento: preenche a janela com o que o webmail preparou. */
async function loadSource(type) {
  setBusy(true);
  status('A preparar a mensagem…');
  const s = await api.source();
  if (!s.ok) { status(s.error, true); return; }
  const at = identities.findIndex((i) => i.index === Number(s.identity));
  if (s.identity !== null && at >= 0) { $('from').selectedIndex = at; setIdentity(identities[at]); }
  $('to').value = s.to;
  $('cc').value = s.cc;
  $('bcc').value = [s.bcc, $('bcc').value].filter(Boolean).join(', ');
  $('subject').value = s.subject;
  if ($('cc').value || $('bcc').value) showCc();
  // Reencaminhar sem a mensagem original não faria sentido: a opção só existe nas respostas.
  $('use-quote').hidden = type === 'forward';
  showQuote(s.quote);
  status('');
  showFiles(s);
  setBusy(false);
  const first = type === 'forward' ? $('to') : $('text');
  first.focus();
}

function showCc() {
  $('row-cc').hidden = false;
  $('row-bcc').hidden = false;
  $('btn-cc').hidden = true;
}

function status(text, isError = false) {
  $('status').hidden = !text;
  $('status').textContent = text || '';
  $('status').classList.toggle('error', isError);
}

function setBusy(on) {
  $('form').inert = on;
  $('btn-send').disabled = on;
  $('btn-attach').disabled = on;
}

async function send() {
  if ($('btn-send').disabled) return;
  hideSuggestions();
  setBusy(true);
  status('A enviar…');
  // Se correr bem, a app fecha esta janela.
  const res = await api.send(content());
  setBusy(false);
  doubt = Boolean(res.doubt) || (doubt && Boolean(res.cancelled));
  if (res.error || !doubt) status(res.error, true);
  else status('Não foi possível confirmar se a mensagem seguiu da primeira vez.', true);
}

// ---------- Anexos ----------

function showFiles({ files, error }) {
  $('files').hidden = !files.length;
  $('files').replaceChildren(...files.map((f, i) => {
    const li = document.createElement('li');
    const name = Object.assign(document.createElement('span'), { textContent: f.name, title: f.name });
    const size = Object.assign(document.createElement('small'), { textContent: f.size });
    const remove = Object.assign(document.createElement('button'), { type: 'button', title: `Retirar ${f.name}` });
    remove.setAttribute('aria-label', remove.title);
    remove.innerHTML = '<svg><use href="#i-close"/></svg>';
    remove.onclick = async () => showFiles(await api.detach(i));
    li.append(name, size, remove);
    return li;
  }));
  status(error, true);
}

// ---------- Sugestões de endereços ----------

/** Texto depois da última vírgula: é o endereço que se está a escrever. */
function typed(input) {
  const cut = Math.max(input.value.lastIndexOf(','), input.value.lastIndexOf(';')) + 1;
  return { before: input.value.slice(0, cut), now: input.value.slice(cut).trim() };
}

const fold = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

function suggest(input) {
  const { now } = typed(input);
  options = now.length < 2 ? [] : contacts.filter((c) => fold(`${c.name} ${c.email}`).includes(fold(now)) && c.email !== now).slice(0, 6);
  choice = 0;
  const box = input.getBoundingClientRect();
  Object.assign($('suggestions').style, { left: `${box.left - 10}px`, top: `${box.bottom + 2}px` });
  drawSuggestions(input);
}

function drawSuggestions(input) {
  $('suggestions').hidden = !options.length;
  $('suggestions').replaceChildren(...options.map((c, i) => {
    const li = document.createElement('li');
    li.setAttribute('role', 'option');
    li.setAttribute('aria-selected', i === choice);
    li.append(c.name ? `${c.name} ` : '', Object.assign(document.createElement('span'), { textContent: c.email }));
    li.onmousedown = (e) => { e.preventDefault(); accept(input, c); };
    return li;
  }));
}

function accept(input, { name, email }) {
  const { before } = typed(input);
  const label = name && !/[,;"<>@]/.test(name) ? `${name} <${email}>` : email;
  input.value = `${before}${before ? ' ' : ''}${label}, `;
  hideSuggestions();
  api.changed(content());
}

function hideSuggestions() {
  options = [];
  $('suggestions').hidden = true;
}

for (const input of document.querySelectorAll('.people')) {
  input.addEventListener('input', () => suggest(input));
  input.addEventListener('blur', hideSuggestions);
  input.addEventListener('keydown', (e) => {
    if (!options.length || e.metaKey || e.ctrlKey) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      choice = (choice + (e.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length;
      drawSuggestions(input);
    } else if (e.key === 'Enter' || e.key === 'Tab') accept(input, options[choice]);
    else if (e.key === 'Escape') hideSuggestions();
    else return;
    e.preventDefault();
  });
}

// ---------- Ligações ----------

$('form').addEventListener('submit', (e) => e.preventDefault());
$('form').addEventListener('input', () => { api.changed(content()); if (!doubt) status(''); });
$('from').onchange = () => { setIdentity(identities[$('from').selectedIndex]); api.changed(content()); };
$('btn-cc').onclick = () => { showCc(); $('cc').focus(); };
$('btn-send').onclick = send;
$('btn-attach').onclick = async () => showFiles(await api.attach());
document.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); } });

const hasFiles = (e) => e.dataTransfer?.types.includes('Files');
document.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); document.body.classList.add('dropping'); } });
document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dropping'); });
document.addEventListener('drop', async (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  document.body.classList.remove('dropping');
  if (!$('form').inert) showFiles(await api.drop([...e.dataTransfer.files]));
});

// O progresso e a resposta vêm por canais diferentes: se chegar depois dela, já não interessa.
api.onProgress((text) => { if ($('form').inert) status(text); });
api.onBusy(setBusy);
api.onFailed((text) => { setBusy(false); status(text, true); });

api.info().then(async (info) => {
  $('title').textContent = info.title;
  document.title = info.title;
  contacts = info.contacts;
  identities = info.identities || [];
  $('row-from').hidden = identities.length < 2;
  $('from').replaceChildren(...identities.map((i) => new Option(i.name ? `${i.name} <${i.email}>` : i.email)));
  $('from').selectedIndex = Math.max(0, identities.findIndex((i) => i.default));
  setIdentity(identities[$('from').selectedIndex] || null);
  if (info.type === 'new') $('btn-send').disabled = false; else await loadSource(info.type);
  api.changed(content());
});

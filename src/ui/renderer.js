'use strict';
const $ = (id) => document.getElementById(id);
const api = window.correio;

// Com ?solo, esta página mostra uma só mensagem, na sua própria janela.
const solo = new URLSearchParams(location.search).has('solo');
document.body.classList.toggle('solo', solo);

let state = null;
let folder = 'SU5CT1g';
let selected = [];       // ids selecionados; quando é só um, é o que está aberto
let anchor = null;       // ponto de partida para seleção com Shift
let cursor = null;       // linha ativa: a última em que se carregou ou a que as setas chegaram
let loose = null;        // mensagem aberta que pode não estar na lista: { folder, m }
let shown = null;        // painel de leitura: { key, body, error, missing, allPeople, allFiles }
let leaving = null;      // mensagens a sair da pasta: { folder, ids, next }
let awaited = null;      // mensagem a abrir assim que aparecer na lista: { folder, id }
let before = null;       // o que estava aberto antes de procurar: { id, top }
let openFirst = false;   // abrir o primeiro resultado assim que a pesquisa acabar
let loadingMore = false;
let syncing = false;
let savedUser = '';
let byKeyboard = false;  // o foco está a ser movido com Tab
let toastTimer = null;
let searchTimer = null;
let readTimer = null;
let previewTimer = null;
let previewsAsked = new Set();
let lastSelection = '';
const saving = new Set(); // anexos a serem gravados: "pasta/id/índice"

const MAX_SPAM = 40;
const MAX_PEOPLE = 3;
const MAX_FILES = 6;
const READ_AFTER = 1000; // ms com a mensagem aberta até contar como lida

// ---------- Dados ----------

const list = () => state?.lists[folder];
const folderInfo = () => state?.folders.find((f) => f.id === folder);
const kind = () => folderInfo()?.kind;

const order = () => state?.orders[folder] || 'desc';
const query = () => $('search').value.trim();
const field = () => document.querySelector('[name=field]:checked').value;

/** Resultados do webmail para o que está escrito na caixa, ou null se ainda não chegaram. */
function results() {
  const s = state?.search;
  return s && s.folder === folder && s.query === query() && s.field === field() && s.status !== 'error'
    && (s.status === 'ok' || s.messages.length) ? s : null;
}

function visible() {
  const all = list()?.messages || [];
  if (!query()) return all;
  if (results()) return results().messages;
  // Enquanto o webmail procura na pasta inteira, mostra já o que coincide nas mensagens carregadas.
  const q = query().toLocaleLowerCase('pt');
  return all.filter((m) => [m.from.name, m.from.email, ...(field() === 'all' ? [m.subject, state.snippets[`${folder}/${m.id}`]] : [])]
    .some((t) => (t || '').toLocaleLowerCase('pt').includes(q)));
}

const isLoose = (id) => loose?.folder === folder && loose.m.id === id;
const message = (id) => visible().find((m) => m.id === id) || (isLoose(id) ? list()?.messages.find((m) => m.id === id) || loose.m : undefined);
const anyUnread = () => selected.some((id) => message(id)?.unread);

/** Nos Enviados e Rascunhos, a pessoa que vem na lista é o destinatário (salvo indicação do webmail). */
const isRecipient = (m) => ['sent', 'drafts'].includes(kind()) !== Boolean(m.labelled);

function person(m) {
  const name = m.from.name || m.from.email;
  if (!isRecipient(m)) return name || '(sem remetente)';
  return name ? `Para: ${name}${m.others ? ` e mais ${m.others}` : ''}` : '(sem destinatário)';
}

const plural = (n, one, many) => (n === 1 ? one : `${n} ${many}`);

// ---------- Desenho ----------
// Os elementos são atualizados no próprio lugar: se fossem refeitos a cada verificação do correio,
// perdia-se o foco do teclado e o texto que estivesse selecionado.

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

const put = (node, text) => { if (node.textContent !== text) node.textContent = text; };
const attr = (node, name, value) => {
  if (value === null || value === false) node.removeAttribute(name);
  else if (node.getAttribute(name) !== String(value)) node.setAttribute(name, value);
};

/** Faz corresponder os filhos de `box` a `items`, reaproveitando os que já existem. */
function keyed(box, items, keyOf, create, update) {
  const keys = new Set(items.map(keyOf));
  const old = new Map();
  for (const node of [...box.children]) if (keys.has(node.dataset.key)) old.set(node.dataset.key, node); else node.remove();
  let at = box.firstElementChild;
  items.forEach((item, i) => {
    const key = keyOf(item, i);
    let node = old.get(key);
    if (!node) { node = create(item, i); node.dataset.key = key; }
    update(node, item, i);
    if (node === at) at = at.nextElementSibling; else box.insertBefore(node, at);
  });
}

function render() {
  if (!state) return;
  if (solo) { renderReader(); return; }
  const present = new Set(visible().map((m) => m.id));
  selected = selected.filter((id) => present.has(id) || isLoose(id));
  if (cursor && !present.has(cursor)) cursor = selected.at(-1) ?? null;
  const focused = document.activeElement;
  renderFolders();
  renderBanner();
  renderList();
  renderReader();
  // Um botão que desapareceu ou ficou inativo não pode levar o foco com ele.
  if (focused !== document.body && (focused.disabled || !focused.getClientRects().length)) focusList();
}

const focusList = () => $('messages').focus({ preventScroll: true });

function renderFolders() {
  keyed($('folders'), state.folders, (f) => f.id, (f) => {
    const b = el('button');
    b.append(icon(f.kind), el('span', 'cut'), el('b'));
    b.onclick = () => openFolder(f.id);
    return b;
  }, (b, f, i) => {
    const [, name, count] = b.children;
    const unread = Number(state.unread[f.id]) || 0;
    put(name, f.name);
    put(count, String(unread || ''));
    count.hidden = !unread;
    b.style.paddingLeft = `${8 + 14 * Math.max(0, (f.kind === 'custom' ? f.level : 1) - 1)}px`;
    b.classList.toggle('first-own', f.kind === 'custom' && state.folders[i - 1]?.kind !== 'custom');
    attr(b, 'aria-current', f.id === folder);
  });
  put($('account'), state.account?.email || '');
}

function renderBanner() {
  const banners = {
    login: ['Precisa de entrar no SAPO Mail.', 'Entrar', api.login],
    offline: [`${state.error}${list() ? ' A mostrar o que está guardado.' : ''}`, 'Tentar', sync],
    error: [state.error, 'Tentar', sync],
  };
  const b = banners[state.status];
  $('banner').hidden = !b;
  if (!b) return;
  $('banner').classList.toggle('error', state.status === 'error');
  put($('banner-text'), b[0]);
  put($('banner-btn'), b[1]);
  $('banner-btn').onclick = () => b[2]();
}

/** O que dizer no lugar das mensagens quando não há nenhuma: [texto, botão, ação], ou null. */
function emptyList(data, rows) {
  if (!data) {
    const why = {
      offline: `Esta pasta ainda não foi guardada ${words.here}.`,
      login: 'Entre no SAPO Mail para ver esta pasta.',
      error: 'Não foi possível abrir esta pasta.',
    }[state.status];
    return why ? [why] : null;
  }
  if (rows.length) return null;
  if (!query()) return ['Pasta vazia.'];
  if (!results()) return null;
  return field() === 'people'
    ? ['Experimente procurar também no assunto e no texto.', 'Procurar em Texto', () => setField('all')]
    : ['Experimente menos palavras, ou outra pasta.'];
}

function renderList() {
  const data = list();
  put($('folder-name'), folderInfo()?.name || '');
  const time = state.lastSync && new Date(state.lastSync).toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit' });
  const waiting = { offline: 'Sem ligação', login: 'Sem sessão', error: 'Sem resposta' }[state.status] || 'A carregar…';
  put($('folder-count'), data ? `${plural(data.total, '1 mensagem', 'mensagens')}${time ? ` · atualizado às ${time}` : ''}` : waiting);
  $('btn-sync').classList.toggle('busy', syncing || state.status === 'connecting');
  const newest = order() === 'desc';
  attr($('btn-order').querySelector('use'), 'href', newest ? '#i-newest' : '#i-oldest');
  put($('btn-order').querySelector('span'), newest ? 'Mais recentes' : 'Mais antigas');
  attr($('btn-order'), 'title', newest ? 'Mais recentes primeiro. Clique para ver as mais antigas primeiro.' : 'Mais antigas primeiro. Clique para ver as mais recentes primeiro.');
  attr($('btn-order'), 'aria-label', `Ordenar por data: ${newest ? 'mais recentes' : 'mais antigas'} primeiro`);
  $('search').placeholder = field() === 'all' ? 'Procurar texto nas mensagens' : 'Procurar por nome ou endereço de email';
  renderSearchStatus();

  const rows = visible();
  keyed($('messages'), rows, (m) => m.id, createRow, updateRow);
  attr($('messages'), 'aria-activedescendant', rows.some((m) => m.id === cursor) ? `msg-${cursor}` : null);

  const empty = emptyList(data, rows);
  $('list-empty').hidden = !empty;
  if (empty) {
    const [text, button] = $('list-empty').children;
    put(text, empty[0]);
    button.hidden = !empty[1];
    put(button, empty[1] || '');
    button.onclick = empty[2] || null;
  }
  $('btn-more').hidden = !(query() ? results()?.more : data && data.messages.length < data.total);
  put($('btn-more'), loadingMore ? 'A carregar…' : query() ? 'Mostrar mais resultados' : `Mostrar mais ${newest ? 'antigas' : 'recentes'}`);
  askPreviews();
}

function createRow(m) {
  const row = el('div', 'msg');
  row.id = `msg-${m.id}`;
  row.dataset.id = m.id;
  row.setAttribute('role', 'option');
  const top = el('div', 'row');
  top.append(el('span', 'from cut'), el('span', 'date'));
  const mid = el('div', 'row');
  mid.append(el('span', 'subject cut'), icon('reply'), icon('forward'), icon('clip'));
  row.append(top, mid, el('div', 'snippet'));
  return row;
}

function updateRow(row, m) {
  const [top, mid, snippet] = row.children;
  const subject = m.subject || '(sem assunto)';
  row.classList.toggle('unread', Boolean(m.unread));
  row.classList.toggle('cursor', m.id === cursor);
  attr(row, 'aria-selected', selected.includes(m.id) ? 'true' : 'false');
  attr(row, 'aria-label', [
    m.unread && 'Não lida', person(m), subject, m.date, m.answered && 'Respondida', m.forwarded && 'Reencaminhada', m.attachments && 'Com anexos',
  ].filter(Boolean).join('. '));
  put(top.children[0], person(m));
  put(top.children[1], m.date);
  put(mid.children[0], subject);
  [m.answered, m.forwarded, m.attachments].forEach((on, i) => mid.children[i + 1].toggleAttribute('hidden', !on));
  put(snippet, state.snippets[`${folder}/${m.id}`] || '');
}

function renderSearchStatus() {
  const s = state.search;
  const own = s && s.folder === folder && s.query === query() && s.field === field();
  let text = '';
  if (query() && own && s.status === 'error') text = `A pesquisa falhou. ${s.error}`;
  else if (query() && own && s.status === 'ok') {
    const n = s.messages.length;
    const found = n ? `${s.more ? 'Mais de ' : ''}${plural(n, '1 mensagem encontrada', 'mensagens encontradas')}` : 'Nenhuma mensagem encontrada';
    text = `${found} nesta pasta.${s.warning ? ` ${s.warning}` : ''}`;
  } else if (query().length === 1 && !own) text = 'Escreva pelo menos 2 letras para procurar na pasta toda.';
  else if (query()) text = `A procurar em toda a pasta ${folderInfo()?.name}…`;
  $('search-status').hidden = !text;
  $('search-status').classList.toggle('error', Boolean(own && s.status === 'error'));
  put($('search-status'), text);
}

/** Pede a pré-visualização das linhas que estão à vista e ainda não a têm. */
function askPreviews() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => {
    if (query() || !list()) return;
    const box = $('scroller').getBoundingClientRect();
    const ids = [...$('messages').children].filter((row) => {
      const r = row.getBoundingClientRect();
      return r.bottom > box.top && r.top < box.bottom && state.snippets[`${folder}/${row.dataset.id}`] === undefined;
    }).map((row) => row.dataset.id);
    if (ids.every((id) => previewsAsked.has(`${folder}/${id}`))) return;
    previewsAsked = new Set(ids.map((id) => `${folder}/${id}`));
    api.preview(folder, ids);
  }, 250);
}

/** Início e fim do nome: corta-se a meio, para se ver sempre a extensão. */
function splitName(name) {
  const chars = [...name];
  const keep = (/\.[^.\s]{1,8}$/.exec(name)?.[0].length || 0) + 10;
  return chars.length > keep + 6 ? [chars.slice(0, -keep).join(''), chars.slice(-keep).join('')] : [name, ''];
}

function renderAttachments(attachments) {
  const key = `${folder}/${selected[0]}`;
  const count = attachments.length;
  const some = shown?.allFiles ? attachments : attachments.slice(0, MAX_FILES);
  $('m-attachments').hidden = !count;
  put($('m-attachments').querySelector('span'), plural(count, '1 anexo', 'anexos'));
  $('btn-save-all').hidden = count < 2;
  attr($('btn-save-all'), 'aria-busy', saving.has(`${key}/null`) ? 'true' : null);
  put($('btn-save-all'), saving.has(`${key}/null`) ? 'A guardar…' : 'Guardar todos…');
  $('btn-all-files').hidden = some.length === count;
  put($('btn-all-files'), `Mostrar mais ${plural(count - some.length, '1 anexo', 'anexos')}`);
  keyed($('attachments'), some, (a, i) => `${key}/${i}/${a.name}`, (a, i) => {
    const b = el('button');
    const name = el('span', 'file');
    const [start, end] = splitName(a.name);
    name.append(el('span', 'start', start), el('span', 'end', end));
    b.append(icon('save'), name, el('small'));
    b.title = `Guardar ${a.name}`;
    b.onclick = () => saveAttachments(i);
    const li = el('li');
    li.append(b);
    return li;
  }, (li, a, i) => {
    const b = li.firstElementChild;
    const busy = saving.has(`${key}/${i}`);
    put(b.lastElementChild, busy ? 'A guardar…' : a.size);
    attr(b, 'aria-busy', busy ? 'true' : null);
    attr(b, 'aria-label', `Guardar ${a.name}, ${busy ? 'a guardar' : a.size}`);
  });
}

const fullName = ({ name, email }) => (name && email && name.toLowerCase() !== email.toLowerCase() ? `${name} <${email}>` : name || email);

function renderPeople(body) {
  const box = $('m-people');
  const lines = [['Para', body?.to], ['Cc', body?.cc]].map(([label, people]) => [label, (people || []).filter((p) => p.name || p.email)]).filter(([, people]) => people.length);
  const drawn = JSON.stringify([shown?.key, lines, shown?.allPeople]);
  if (box.dataset.drawn === drawn) return;
  box.dataset.drawn = drawn;
  box.replaceChildren(...lines.map(([label, people]) => {
    const some = shown?.allPeople ? people : people.slice(0, MAX_PEOPLE);
    const p = el('p', '', `${label}: `);
    some.forEach((x, i) => {
      const who = el('span', '', fullName(x));
      if (x.email) who.dataset.email = x.email;
      p.append(i ? ', ' : '', who);
    });
    if (some.length < people.length) {
      const more = el('button', 'link', `e mais ${people.length - some.length}`);
      more.onclick = () => {
        shown.allPeople = true;
        renderReader();
        box.tabIndex = -1;
        box.focus();
      };
      p.append(' ', more);
    }
    return p;
  }));
}

function renderTools() {
  const drafts = kind() === 'drafts';
  const trash = kind() === 'trash';
  const spam = kind() === 'spam';
  const unread = anyUnread();
  $('btn-continue').hidden = !drafts;
  for (const b of ['btn-reply', 'btn-reply-all', 'btn-forward', 'btn-web']) $(b).hidden = drafts;
  $('btn-spam').hidden = trash;
  $('btn-restore').hidden = !trash;
  for (const b of ['btn-remove', 'btn-spam', 'btn-restore', 'btn-read']) $(b).disabled = !selected.length;
  for (const b of ['btn-reply', 'btn-reply-all', 'btn-forward']) $(b).disabled = !canAnswer();
  $('btn-continue').disabled = selected.length !== 1;
  const label = (b, name, text, title) => {
    attr($(b).querySelector('use'), 'href', `#i-${name}`);
    put($(b).querySelector('span'), text);
    attr($(b), 'aria-label', title.replace(/ \(.*/, ''));
    attr($(b), 'title', title);
  };
  if (spam) label('btn-spam', 'not-spam', 'Não é spam', keys('Não é spam (⇧⌘J)'));
  else label('btn-spam', 'spam', 'Spam', keys('Marcar como spam (⇧⌘J)'));
  if (unread) label('btn-read', 'read', 'Lida', keys('Marcar como lida (⇧⌘U)'));
  else label('btn-read', 'unread', 'Não lida', keys('Marcar como não lida (⇧⌘U)'));

  // O menu do Mac só mostra ativo o que se pode fazer agora.
  const selection = {
    count: selected.length, kind: kind() || '', answer: canAnswer(), unread,
    attachments: selected.length === 1 && isShown(selected[0]) ? shown.body?.attachments?.length || 0 : 0,
  };
  if (JSON.stringify(selection) === lastSelection) return;
  lastSelection = JSON.stringify(selection);
  api.selection(selection);
}

const isShown = (id) => shown?.key === `${folder}/${id}`;

function renderReader() {
  renderTools();
  const many = selected.length > 1;
  const id = selected[0];
  const m = !many && message(id);
  $('message').hidden = !m;
  $('empty').hidden = Boolean(m);
  if (!m) {
    put($('empty'), many ? `${selected.length} mensagens selecionadas` : 'Nenhuma mensagem selecionada');
    return;
  }

  const body = isShown(id) ? shown.body : null;
  const error = isShown(id) ? shown.error : null;
  const from = body?.from || (isRecipient(m) ? { name: '', email: state.account?.email || '' } : m.from);
  put($('m-subject'), m.subject || '(sem assunto)');
  if (solo) document.title = m.subject || '(sem assunto)';
  put($('m-from'), from.name || from.email || '(sem remetente)');
  put($('m-email'), from.name && from.email && from.name.toLowerCase() !== from.email.toLowerCase() ? `<${from.email}>` : '');
  for (const node of ['m-from', 'm-email']) attr($(node), 'data-email', from.email || null);
  put($('m-date'), body?.fullDate || m.date);
  renderPeople(body);
  renderAttachments(body?.attachments || []);
  $('m-missing').hidden = !(body && shown.missing);
  put($('m-missing').querySelector('span'), `${plural(shown?.missing || 0, '1 imagem desta mensagem não pode ser mostrada', 'imagens desta mensagem não podem ser mostradas')} aqui.`);
  $('m-loading').hidden = Boolean(body);
  $('m-loading').classList.toggle('error', Boolean(error));
  put($('m-loading'), error || 'A abrir…');
  $('m-body').hidden = !body;
}

// ---------- Corpo da mensagem ----------
// O HTML do e-mail é mostrado num iframe sem scripts. As imagens remotas só carregam a pedido,
// porque avisam o remetente de que a mensagem foi aberta.

const REMOTE = /^(https?:)?\/\//i;

/** Imagem que veio dentro da mensagem: o webmail indica-a com um endereço seu. */
function isEmbedded(src) {
  try {
    const u = new URL(src, 'https://webmail.invalid/v7/');
    return u.pathname.endsWith('/view.php') && u.searchParams.get('actionID') === 'view_attach';
  } catch { return false; }
}

function buildDocument(body, showImages) {
  const doc = new DOMParser().parseFromString(body.html, 'text/html');
  const parts = new Map(body.parts.map((p) => [String(p.id), p.html]));
  const insert = (target, html) => {
    const inner = new DOMParser().parseFromString(html, 'text/html');
    const box = doc.createElement('div');
    box.append(...inner.querySelectorAll('head style'), ...inner.body.childNodes);
    if (target) target.replaceWith(box); else doc.body.append(box);
  };
  for (const frame of doc.querySelectorAll('iframe')) {
    const html = parts.get(frame.id);
    parts.delete(frame.id);
    if (html === undefined) frame.remove(); else insert(frame, html);
  }
  for (const html of parts.values()) insert(null, html);

  doc.querySelectorAll('script, iframe, frame, object, embed, link, meta, base, form input[type=hidden]').forEach((n) => n.remove());
  // Avisos que o webmail junta à mensagem: só ficam se não houver mais nada para ler.
  const notices = [...doc.querySelectorAll('[class*="mimeStatus"], .mimePartInfo, .mimeHeader')];
  const noticeText = notices.map((n) => n.textContent).join('').trim().length;
  if (doc.body.textContent.trim().length > noticeText) notices.forEach((n) => n.remove());

  const apply = (node, src) => {
    if (node.tagName === 'IMG' || node.hasAttribute('src')) node.setAttribute('src', src);
    else if (node.hasAttribute('background')) node.setAttribute('background', src);
    else node.style.backgroundImage = `url("${src.replace(/["\\]/g, encodeURIComponent)}")`;
  };
  const embedded = new Set();
  let blocked = 0;
  let missing = 0;
  for (const node of doc.querySelectorAll('[htmlimgblocked], img')) {
    const src = node.getAttribute('htmlimgblocked') || node.getAttribute('src') || '';
    const isImage = node.tagName === 'IMG';
    if (/^data:/i.test(src)) { apply(node, src); continue; }
    if (isEmbedded(src)) {
      if (!isImage) continue;
      node.removeAttribute('src');
      node.dataset.embedded = src;
      embedded.add(src);
      continue;
    }
    if (REMOTE.test(src)) {
      blocked++;
      if (showImages) { apply(node, src); continue; }
    } else if (src && isImage) missing++;
    if (isImage) node.remove();
  }
  const isHtml = body.parts.length > 0;
  const csp = `default-src 'none'; style-src 'unsafe-inline'; img-src data:${showImages ? ' https: http:' : ''}`;
  const css = isHtml
    ? 'html{background:#fff;color:#111;color-scheme:light}'
    : `:root{color-scheme:light dark;background:#fff;color:#1d211c}body{white-space:normal;max-width:78ch}
@media(prefers-color-scheme:dark){:root{background:#1c1e1b;color:#e8ebe5}a{color:#8fcf93}}`;
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}"><base target="_blank">
<style>${css}body{margin:18px 22px;font:14px/1.55 -apple-system,system-ui,sans-serif;overflow-wrap:anywhere}img{max-width:100%;height:auto}img[data-embedded]:not([src]){display:none}pre{white-space:pre-wrap;font:inherit}</style>
</head><body>${doc.body.innerHTML}</body></html>`;
  return { html, blocked, embedded, missing, isHtml };
}

/** Põe na mensagem as imagens embutidas que já chegaram e conta as que faltam. */
function placeEmbedded() {
  let absent = 0;
  for (const img of $('m-body').contentDocument?.querySelectorAll('img[data-embedded]') || []) {
    const data = shown?.body?.images?.[img.dataset.embedded];
    if (data) img.src = data; else absent++;
  }
  return absent;
}

function showBody(images = false) {
  const current = shown;
  const { html, blocked, embedded, missing, isHtml } = buildDocument(current.body, images);
  const wanted = [...embedded].filter((src) => !current.body.images?.[src]);
  const [where, id] = [folder, selected[0]];
  const asked = wanted.length ? api.images(where, id, wanted) : Promise.resolve({ images: {} });
  const frame = $('m-body');
  frame.classList.toggle('paper', isHtml);
  current.missing = missing;
  frame.onload = async () => {
    watchFrame(frame);
    placeEmbedded();
    const got = await asked;
    if (shown !== current) return;
    current.body.images = { ...current.body.images, ...got.images };
    current.missing = missing + placeEmbedded();
    renderReader();
  };
  $('m-link').hidden = true;
  frame.srcdoc = html;
  $('m-images').hidden = images || !blocked;
}

/** Teclado, foco e destino das ligações dentro da mensagem. */
function watchFrame(frame) {
  const { contentDocument: doc, contentWindow: win } = frame;
  if (!doc) return;
  const link = (e) => {
    const href = e.target.closest?.('a[href]')?.href || '';
    $('m-link').hidden = !href;
    $('m-link').textContent = href;
  };
  doc.addEventListener('keydown', onKey);
  doc.addEventListener('mouseover', link);
  doc.addEventListener('focusin', link);
  for (const type of ['mouseleave', 'focusout']) doc.addEventListener(type, () => { $('m-link').hidden = true; });
  doc.addEventListener('mousedown', () => { byKeyboard = false; frame.classList.remove('reached'); });
  win.addEventListener('focus', () => frame.classList.toggle('reached', byKeyboard));
  win.addEventListener('blur', () => { frame.classList.remove('reached'); $('m-link').hidden = true; });
}

/** `quiet`: abrir sem contar como leitura (por exemplo, com o botão direito). */
async function openMessage(id, { quiet = false } = {}) {
  const key = `${folder}/${id}`;
  const where = folder;
  if (!isShown(id) || shown.error) {
    const current = { key, body: null };
    shown = current;
    $('m-images').hidden = true;
    $('m-link').hidden = true;
    renderReader();
    const res = await api.body(where, id);
    if (shown !== current) return;
    if (!res.ok) {
      current.error = `Não foi possível abrir a mensagem. ${res.error}`;
      renderReader();
      say(current.error, true);
      return;
    }
    current.body = res.body;
    showBody();
    renderReader();
  }
  if (!quiet) readSoon(where, id);
}

/** Passar pelas mensagens com as setas não as marca como lidas: só ficar um segundo numa delas. */
function readSoon(where, id) {
  clearTimeout(readTimer);
  if (!message(id)?.unread) return;
  readTimer = setTimeout(() => {
    if (folder === where && selected.length === 1 && selected[0] === id && shown?.body && message(id)?.unread) setRead(where, [id], true);
  }, READ_AFTER);
}

async function setRead(where, ids, read) {
  const res = await api.setRead(where, ids, read);
  if (!res.ok) { fail(`Não foi possível marcar como ${read ? 'lida' : 'não lida'}.`, res); return; }
  if (loose?.folder === where && ids.includes(loose.m.id)) loose.m = { ...loose.m, unread: !read };
  render();
}

// ---------- Ações ----------

function openFolder(id) {
  folder = id;
  selected = [];
  cursor = null;
  anchor = null;
  loose = null;
  shown = null;
  before = null;
  openFirst = false;
  clearTimeout(searchTimer);
  clearTimeout(readTimer);
  $('search').value = '';
  $('scroller').scrollTop = 0;
  render();
  api.openFolder(id);
}

async function sync() {
  syncing = true;
  $('btn-sync').classList.add('busy');
  await api.sync();
  syncing = false;
  if (state) $('btn-sync').classList.toggle('busy', state.status === 'connecting');
}

function select(id, { toggle = false, range = false, quiet = false } = {}) {
  const ids = visible().map((m) => m.id);
  clearTimeout(readTimer);
  getSelection().removeAllRanges();
  if (range && ids.includes(anchor) && ids.includes(id)) {
    const [a, b] = [ids.indexOf(anchor), ids.indexOf(id)].sort((x, y) => x - y);
    selected = ids.slice(a, b + 1);
  } else if (toggle) {
    selected = selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id];
    anchor = id;
  } else {
    selected = [id];
    anchor = id;
  }
  cursor = id;
  if (loose && !selected.includes(loose.m.id)) loose = null;
  renderList();
  renderReader();
  document.getElementById(`msg-${id}`)?.scrollIntoView({ block: 'nearest' });
  if (selected.length === 1) openMessage(selected[0], { quiet });
}

function selectAll() {
  if (solo || document.activeElement === $('m-body')) {
    const win = $('m-body').contentWindow;
    if (win?.document.body) win.getSelection().selectAllChildren(win.document.body);
    return;
  }
  const ids = visible().map((m) => m.id);
  if (!ids.length) return;
  clearTimeout(readTimer);
  getSelection().removeAllRanges();
  selected = ids;
  if (!ids.includes(cursor)) [cursor] = ids;
  anchor = cursor;
  renderList();
  renderReader();
  focusList();
  if (ids.length === 1) openMessage(ids[0]);
}

async function moveAway({ call, done, failed }) {
  if (!selected.length) return;
  clearTimeout(readTimer);
  const ids = [...selected];
  const where = folder;
  const shownIds = visible().map((m) => m.id);
  const rest = shownIds.filter((id) => !ids.includes(id));
  const last = Math.max(...ids.map((id) => shownIds.indexOf(id)));
  const move = { folder, ids, next: shownIds.slice(last + 1).find((id) => rest.includes(id)) || rest.at(-1) };
  leaving = move;
  const res = await call(where, ids);
  // Se correu bem, a lista já sem estas mensagens pode ainda vir a caminho.
  if (!res.ok && leaving === move) leaving = null;
  if (res.cancelled) return;
  if (!res.ok) { fail(failed(ids.length), res); return; }
  if (solo) { api.done(done(ids.length), res.undo); return; }
  if (loose && ids.includes(loose.m.id)) { loose = null; render(); }
  toast(done(ids.length), res.undo ? { action: { label: 'Anular', run: undo } } : {});
}

/** Tal como no Mail: quando as mensagens saem da lista, abre a seguinte sem esperar pelo servidor. */
function selectAfterMove() {
  if (!leaving || leaving.folder !== folder) return;
  if (visible().some((m) => leaving.ids.includes(m.id))) return;
  const { next } = leaving;
  leaving = null;
  if (next && !selected.length) select(next);
}

async function undo() {
  $('toast').hidden = true;
  const res = await api.undo();
  if (res.empty) { toast('Não há nada para anular.'); return; }
  if (!res.ok) { fail('Não foi possível anular.', res); return; }
  const name = state.folders.find((f) => f.id === res.folder)?.name;
  toast(`${plural(res.count, 'Mensagem reposta', 'mensagens repostas')} na pasta ${name}.`);
  if (!solo && folder === res.folder) awaited = { folder, id: res.ids[0] };
  selectAwaited();
}

function selectAwaited() {
  if (!awaited) return;
  if (awaited.folder !== folder) { awaited = null; return; }
  if (!visible().some((m) => m.id === awaited.id)) return;
  const { id } = awaited;
  awaited = null;
  select(id);
}

// ---------- Pesquisa e ordem ----------

/** Procura no webmail, na pasta inteira. Sem texto, volta à lista normal. */
function search() {
  clearTimeout(searchTimer);
  api.search(folder, field(), query());
}

function searchChanged() {
  openFirst = false;
  if (query() && !before) before = { id: selected.length === 1 ? selected[0] : null, top: $('scroller').scrollTop };
  render();
  clearTimeout(searchTimer);
  if (!query()) backFromSearch();
  if (query().length !== 1) searchTimer = setTimeout(search, query() ? 700 : 0);
}

/** Ao limpar a pesquisa, volta à mensagem que estava aberta antes. */
function backFromSearch() {
  if (!before) return;
  const { id, top } = before;
  before = null;
  $('scroller').scrollTop = top;
  if (!selected.length && id && message(id)) select(id, { quiet: true });
}

function clearSearch() {
  $('search').value = '';
  searchChanged();
}

function setField(value) {
  document.querySelector(`[name=field][value=${value}]`).checked = true;
  render();
  if (query()) search();
}

function goToFirst() {
  openFirst = false;
  const [first] = visible();
  if (!first) return;
  focusList();
  select(first.id);
}

async function toggleOrder() {
  if ($('btn-order').ariaBusy === 'true') return;
  $('btn-order').ariaBusy = 'true';
  $('scroller').scrollTop = 0;
  const res = await api.setOrder(folder, order() === 'desc' ? 'asc' : 'desc');
  $('btn-order').ariaBusy = null;
  if (!res.ok) fail('A ordem não mudou.', res);
}

async function showMore() {
  if (loadingMore) return;
  loadingMore = true;
  renderList();
  if (query()) await api.search(folder, field(), query(), { more: true }); else await api.openFolder(folder, { more: true });
  loadingMore = false;
  render();
}

// ---------- Anexos, respostas e comandos ----------

async function saveAttachments(index) {
  const id = selected[0];
  const key = `${folder}/${id}/${index}`;
  if (saving.has(key)) return;
  saving.add(key);
  renderReader();
  const res = await api.saveAttachments(folder, id, index);
  saving.delete(key);
  renderReader();
  if (res.cancelled) return;
  if (res.partial) { toast(res.error, { error: true }); return; }
  if (!res.ok) { fail(index === null ? 'Os anexos não foram guardados.' : 'O anexo não foi guardado.', res); return; }
  toast(res.count === 1 ? `"${res.name}" guardado em ${res.folder}.` : `${res.count} anexos guardados em ${res.folder}.`, { action: { label: words.reveal, run: api.revealSaved } });
}

/** Responde-se a uma mensagem de cada vez; um rascunho acaba-se no webmail. */
const canAnswer = () => selected.length === 1 && kind() !== 'drafts';
const answer = (type) => { if (canAnswer()) api.compose({ type, folder, id: selected[0] }); };

const actions = {
  remove: () => {
    const forever = ['trash', 'spam'].includes(kind());
    return moveAway({
      call: api.remove,
      done: (n) => (forever
        ? plural(n, 'Mensagem apagada de vez no webmail.', 'mensagens apagadas de vez no webmail.')
        : plural(n, 'Mensagem movida para o Lixo do webmail.', 'mensagens movidas para o Lixo do webmail.')),
      failed: (n) => (n === 1 ? 'A mensagem não foi apagada.' : 'As mensagens não foram apagadas.'),
    });
  },
  spam: () => {
    if (kind() === 'trash') return null;
    if (selected.length > MAX_SPAM) { toast(`O SAPO só aceita ${MAX_SPAM} mensagens de cada vez.`, { error: true }); return null; }
    const isSpam = kind() !== 'spam';
    return moveAway({
      call: (f, ids) => api.reportSpam(f, ids, isSpam),
      done: (n) => (isSpam
        ? plural(n, 'Mensagem marcada como spam no webmail.', 'mensagens marcadas como spam no webmail.')
        : plural(n, 'Mensagem devolvida à Caixa de Entrada.', 'mensagens devolvidas à Caixa de Entrada.')),
      failed: (n) => (isSpam
        ? (n === 1 ? 'A mensagem não foi marcada como spam.' : 'As mensagens não foram marcadas como spam.')
        : (n === 1 ? 'A mensagem não voltou à Caixa de Entrada.' : 'As mensagens não voltaram à Caixa de Entrada.')),
    });
  },
  restore: () => kind() === 'trash' && moveAway({
    call: api.restore,
    done: (n) => plural(n, 'Mensagem reposta na Caixa de Entrada.', 'mensagens repostas na Caixa de Entrada.'),
    failed: (n) => (n === 1 ? 'A mensagem não voltou à Caixa de Entrada.' : 'As mensagens não voltaram à Caixa de Entrada.'),
  }),
  'toggle-read': () => {
    clearTimeout(readTimer);
    if (selected.length) setRead(folder, [...selected], anyUnread());
  },
  webmail: () => api.openWebmail(folder, selected.length === 1 ? selected[0] : null),
  /** Um rascunho continua-se no webmail; o resto abre numa janela própria. */
  open: () => {
    if (selected.length !== 1 || solo) return;
    if (kind() === 'drafts') actions.webmail(); else api.openWindow(folder, selected[0]);
  },
  reply: () => answer('reply'),
  reply_all: () => answer('reply_all'),
  forward: () => answer('forward'),
  search: () => $('search').select(),
  settings: () => openSettings(),
  sync,
  undo,
  'select-all': selectAll,
  'save-attachments': () => {
    const count = shown?.body?.attachments?.length;
    if (count) saveAttachments(count === 1 ? 0 : null);
  },
};

// ---------- Definições ----------

function showSettings(s) {
  $('set-minutes').min = s.minMinutes;
  $('set-minutes').max = s.maxMinutes;
  $('set-minutes').value = s.syncMinutes;
  $('set-hint').textContent = `Entre ${s.minMinutes} e ${s.maxMinutes} minutos. Também funciona com a janela fechada.`;
  $('set-notify').checked = s.notifications;
  $('set-login').checked = s.openAtLogin;
  $('set-login').disabled = !s.canOpenAtLogin;
}

function credentialsState(text, problem = false, wrong = null) {
  $('cred-state').classList.toggle('error', problem);
  put($('cred-state'), text);
  for (const id of ['cred-user', 'cred-pass']) attr($(id), 'aria-invalid', id === wrong ? 'true' : null);
  if (wrong) $(wrong).focus();
}

/** A palavra-passe guardada nunca volta para esta janela: só se sabe que existe. */
function showCredentials(s) {
  savedUser = s.user || '';
  $('cred-user').value = savedUser;
  $('cred-pass').value = '';
  $('cred-pass').placeholder = s.user ? '•••••••• (guardada)' : '';
  $('cred-forget').hidden = !s.user;
  const problem = {
    rejected: 'O SAPO não aceitou estes dados. Escreva-os de novo para voltarem a ser usados.',
    extra: 'O SAPO pediu mais uma confirmação (código ou imagem). Entre uma vez à mão para voltarem a ser usados.',
  }[s.loginBlock];
  credentialsState(problem || (s.user
    ? `Guardados e cifrados com ${words.keychain}. São usados quando o SAPO pedir para entrar.`
    : `Opcional. Ficam cifrados com ${words.keychain} e só são escritos na página de login do SAPO.`), Boolean(problem));
}

/** Devolve true se ficaram guardados. */
async function saveCredentials({ closing = false } = {}) {
  const wrong = !$('cred-user').value.trim() ? 'cred-user' : !$('cred-pass').value ? 'cred-pass' : null;
  if (wrong) {
    credentialsState(`Falta ${wrong === 'cred-user' ? 'o utilizador' : 'a palavra-passe'}.${closing ? ' Para fechar sem guardar, carregue em Esc.' : ''}`, true, wrong);
    return false;
  }
  const s = await api.saveCredentials($('cred-user').value, $('cred-pass').value);
  if (s.error) { credentialsState(s.error, true); return false; }
  showCredentials(s);
  return true;
}

/** O que se escreveu e não se guardou não se perde ao fechar. */
async function closeSettings() {
  const user = $('cred-user').value.trim();
  if ($('cred-pass').value || (user && user !== savedUser)) {
    if (!await saveCredentials({ closing: true })) return;
    toast('Dados de acesso guardados.');
  }
  $('settings').close();
}

$('set-login-text').textContent = words.startup;
async function openSettings() {
  const s = await api.settings();
  showSettings(s);
  showCredentials(s);
  if (!$('settings').open) $('settings').showModal();
}

const changeSetting = async (patch) => showSettings(await api.changeSettings(patch));

// ---------- Avisos ----------

/** Para leitores de ecrã. Esvazia primeiro, para o mesmo aviso ser lido duas vezes seguidas. */
function say(text, isError = false) {
  const region = $(isError ? 'say-error' : 'say');
  region.textContent = '';
  setTimeout(() => { region.textContent = text; }, 50);
}

function toast(text, { error = false, action = null } = {}) {
  const t = $('toast');
  const button = t.querySelector('button');
  t.querySelector('span').textContent = text;
  button.hidden = !action;
  button.textContent = action?.label || '';
  button.onclick = () => { t.hidden = true; action.run(); };
  t.classList.toggle('error', error);
  t.hidden = false;
  say(action ? `${text} ${action.label} disponível.` : text, error);
  clearTimeout(toastTimer);
  const hide = () => {
    if (t.matches(':hover, :focus-within')) toastTimer = setTimeout(hide, 1000); else t.hidden = true;
  };
  toastTimer = setTimeout(hide, error || action ? 8000 : 3500);
}

const fail = (what, res) => toast(`${what} ${res.error}`, { error: true });

// ---------- Teclado e rato ----------

const inText = () => document.activeElement?.matches('input:not([type=radio], [type=checkbox])');

function scrollMessage(share) {
  const win = $('m-body').contentWindow;
  win?.scrollBy({ top: share * win.innerHeight });
}

function onKey(e) {
  if ($('settings').open) return;
  if (e.key === 'Tab') byKeyboard = true;
  if (e.target?.tagName === 'INPUT' || e.metaKey || e.ctrlKey || e.altKey) return;
  const inMessage = e.currentTarget !== document;
  const onButton = !inMessage && Boolean(e.target.closest?.('button'));
  if (e.key === 'Delete' || e.key === 'Backspace') {
    // Só com a lista ou a mensagem à frente: num botão, a tecla não pode apagar correio.
    if (onButton) return;
    e.preventDefault();
    actions.remove();
    return;
  }
  if (inMessage) return;
  if ((e.key === ' ' || e.key === 'Enter') && !onButton) {
    e.preventDefault();
    if (e.key === ' ') scrollMessage(e.shiftKey ? -0.9 : 0.9); else actions.open();
    return;
  }
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (!step) return;
  e.preventDefault();
  if (solo) { scrollMessage(step * 0.1); return; }
  const ids = visible().map((m) => m.id);
  const at = ids.indexOf(cursor);
  const next = ids[at < 0 ? 0 : Math.min(ids.length - 1, Math.max(0, at + step))];
  if (!next) return;
  focusList();
  select(next, { range: e.shiftKey });
}

$('messages').addEventListener('click', (e) => {
  const row = e.target.closest('.msg');
  if (row) select(row.dataset.id, { toggle: e.metaKey || e.ctrlKey, range: e.shiftKey });
});
$('messages').addEventListener('dblclick', (e) => {
  if (e.target.closest('.msg') && !e.metaKey && !e.ctrlKey && !e.shiftKey) actions.open();
});
document.addEventListener('contextmenu', (e) => {
  const row = e.target.closest?.('.msg');
  const address = e.target.closest?.('[data-email]');
  if (!row && !(address && getSelection().isCollapsed)) return;
  e.preventDefault();
  if (!row) { api.addressMenu(address.dataset.email); return; }
  if (!selected.includes(row.dataset.id)) select(row.dataset.id, { quiet: true });
  focusList();
  api.messageMenu();
});
// Como nas apps do Mac, carregar num botão da barra não tira o foco à lista.
document.addEventListener('mousedown', (e) => {
  byKeyboard = false;
  if (e.target.closest?.('.bar button, .options > button, .notice button, #btn-compose, #toast button')) e.preventDefault();
}, true);
document.addEventListener('mouseover', (e) => {
  const cut = e.target.closest?.('.cut');
  if (cut) cut.title = cut.scrollWidth > cut.clientWidth ? cut.textContent : '';
});
document.addEventListener('keydown', onKey);
$('scroller').addEventListener('scroll', askPreviews);

// ---------- Ligações ----------

$('search').addEventListener('input', searchChanged);
$('search').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') { e.preventDefault(); goToFirst(); }
  if (e.key === 'Enter' && query()) {
    if (results()) goToFirst(); else { search(); openFirst = true; }
  }
  if (e.key === 'Escape') { e.preventDefault(); clearSearch(); }
});
document.querySelectorAll('[name=field]').forEach((r) => r.addEventListener('change', () => { render(); if (query()) search(); }));
$('btn-order').onclick = toggleOrder;
$('btn-more').onclick = showMore;
$('btn-sync').onclick = sync;
$('btn-compose').onclick = () => api.compose();
$('btn-settings').onclick = openSettings;
$('set-close').onclick = closeSettings;
$('settings').addEventListener('close', () => { $('cred-pass').value = ''; });
$('cred-save').onclick = () => saveCredentials();
$('cred-forget').onclick = async () => showCredentials(await api.forgetCredentials());
for (const id of ['cred-user', 'cred-pass']) $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') saveCredentials(); });
// Vale logo ao mudar; um valor vazio ou fora dos limites é corrigido.
$('set-minutes').onchange = () => changeSetting($('set-minutes').value ? { syncMinutes: Number($('set-minutes').value) } : {});
$('set-notify').onchange = () => changeSetting({ notifications: $('set-notify').checked });
$('set-login').onchange = () => changeSetting({ openAtLogin: $('set-login').checked });
$('btn-reply').onclick = actions.reply;
$('btn-reply-all').onclick = actions.reply_all;
$('btn-forward').onclick = actions.forward;
$('btn-remove').onclick = actions.remove;
$('btn-spam').onclick = actions.spam;
$('btn-restore').onclick = actions.restore;
$('btn-read').onclick = actions['toggle-read'];
for (const id of ['btn-web', 'btn-continue', 'btn-missing']) $(id).onclick = actions.webmail;
$('btn-save-all').onclick = () => saveAttachments(null);
$('btn-all-files').onclick = () => {
  shown.allFiles = true;
  renderReader();
  $('attachments').children[MAX_FILES]?.firstElementChild.focus();
};
$('btn-images').onclick = () => showBody(true);

api.onState((s) => {
  state = s;
  render();
  if (solo) return;
  selectAfterMove();
  selectAwaited();
  if (openFirst && results()) goToFirst();
});
api.onToast((text, canUndo) => toast(text, canUndo ? { action: { label: 'Anular', run: undo } } : {}));
api.onCommand((name) => {
  // Num campo de texto, estes atalhos são do texto e não das mensagens.
  if (inText() && ['remove', 'undo', 'select-all'].includes(name)) {
    if (name === 'select-all') document.activeElement.select();
    else if (name === 'undo') document.execCommand('undo');
    else if (document.activeElement === $('search')) clearSearch();
    else document.activeElement.value = '';
    return;
  }
  if (!$('settings').open) actions[name]?.();
});
/** Do aviso de correio novo: abre a mensagem mesmo que não esteja na lista à vista. */
api.onOpenMessage((where, m) => {
  if (folder !== where) openFolder(where); else if (query()) { before = null; clearSearch(); }
  loose = { folder: where, m };
  select(m.id);
  focusList();
});

(async () => {
  const opened = solo ? await api.windowMessage() : null;
  state = await api.state();
  if (!opened) { render(); focusList(); return; }
  loose = opened;
  folder = opened.folder;
  selected = [opened.m.id];
  render();
  openMessage(opened.m.id);
})();

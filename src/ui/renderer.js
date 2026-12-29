'use strict';
const $ = (id) => document.getElementById(id);
const api = window.correio;

let state = null;
let folder = 'SU5CT1g';
let selected = [];       // ids selecionados; o último é o que está aberto
let anchor = null;       // ponto de partida para seleção com Shift
let shown = null;        // mensagem no painel de leitura: { key, body, error, images }
let toastTimer = null;
let searchTimer = null;
const saving = new Set(); // anexos a serem gravados: "pasta/id/índice"
let leaving = null;      // mensagens a sair da pasta: { folder, ids, next }

const MAX_SPAM = 40;

// ---------- Dados ----------

const list = () => state?.lists[folder];
const folderInfo = () => state?.folders.find((f) => f.id === folder);
const isSpamFolder = () => folderInfo()?.kind === 'spam';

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

const message = (id) => visible().find((m) => m.id === id);

function sender(m) {
  return m.from.name || m.from.email || '(sem remetente)';
}

// ---------- Desenho ----------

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

function render() {
  if (!state) return;
  const present = new Set(visible().map((m) => m.id));
  selected = selected.filter((id) => present.has(id));
  renderFolders();
  renderBanner();
  renderList();
  renderReader();
}

function renderFolders() {
  const nodes = [];
  state.folders.forEach((f, i) => {
    if (f.kind === 'custom' && state.folders[i - 1]?.kind !== 'custom') nodes.push(el('hr'));
    const b = el('button');
    b.append(icon(f.kind), el('span', '', f.name));
    b.style.paddingLeft = `${8 + 14 * Math.max(0, (f.kind === 'custom' ? f.level : 1) - 1)}px`;
    const unread = Number(state.unread[f.id]) || 0;
    if (unread) b.append(el('b', '', unread));
    if (f.id === folder) b.setAttribute('aria-current', 'true');
    b.onclick = () => openFolder(f.id);
    nodes.push(b);
  });
  $('folders').replaceChildren(...nodes);
  $('account').textContent = state.account?.email || '';
}

function renderBanner() {
  const banners = {
    login: ['Precisa de entrar no SAPO Mail.', 'Entrar', api.login],
    offline: [`${state.error} A mostrar o que está guardado.`, 'Tentar', sync],
    error: [state.error, 'Tentar', sync],
  };
  const b = banners[state.status];
  $('banner').hidden = !b;
  if (!b) return;
  [$('banner-text').textContent, $('banner-btn').textContent, $('banner-btn').onclick] = [b[0], b[1], () => b[2]()];
}

function renderList() {
  const data = list();
  $('folder-name').textContent = folderInfo()?.name || '';
  const time = state.lastSync && new Date(state.lastSync).toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit' });
  $('folder-count').textContent = data
    ? `${data.total} ${data.total === 1 ? 'mensagem' : 'mensagens'}${time ? ` · atualizado às ${time}` : ''}`
    : 'A carregar…';
  $('btn-sync').classList.toggle('busy', state.status === 'connecting');
  const newest = order() === 'desc';
  $('btn-order').querySelector('use').setAttribute('href', newest ? '#i-newest' : '#i-oldest');
  $('btn-order').title = newest ? 'Mais recentes primeiro. Clique para ver as mais antigas primeiro.' : 'Mais antigas primeiro. Clique para ver as mais recentes primeiro.';
  $('btn-order').setAttribute('aria-label', `Ordenar por data: ${newest ? 'mais recentes' : 'mais antigas'} primeiro`);
  $('search').placeholder = field() === 'all' ? 'Procurar texto nas mensagens' : 'Procurar por nome ou endereço de email';
  renderSearchStatus();

  const rows = visible().map((m) => {
    const row = el('div', `msg${m.unread ? ' unread' : ''}`);
    row.dataset.id = m.id;
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(selected.includes(m.id)));
    const top = el('div', 'row');
    top.append(el('span', 'from', sender(m)), el('span', 'date', m.date));
    const mid = el('div', 'row');
    mid.append(el('span', 'subject', m.subject || '(sem assunto)'));
    if (m.answered) mid.append(icon('reply'));
    if (m.forwarded) mid.append(icon('forward'));
    if (m.attachments) mid.append(icon('clip'));
    row.append(top, mid, el('div', 'snippet', state.snippets[`${folder}/${m.id}`] || ''));
    return row;
  });
  if (data && !rows.length && (!query() || results())) rows.push(el('div', 'empty', query() ? 'Nenhuma mensagem encontrada.' : 'Pasta vazia.'));
  const hasMore = query() ? results()?.more : data && data.messages.length < data.total;
  if (hasMore) {
    const more = el('button', 'more', query() ? 'Mostrar mais resultados' : `Mostrar mais ${newest ? 'antigas' : 'recentes'}`);
    more.onclick = () => {
      more.disabled = true;
      more.textContent = 'A carregar…';
      if (query()) api.search(folder, field(), query(), { more: true }); else api.openFolder(folder, { more: true });
    };
    rows.push(more);
  }
  const box = $('messages');
  const top = box.scrollTop;
  box.replaceChildren(...rows);
  box.scrollTop = top;
}

function renderSearchStatus() {
  const s = state.search;
  const own = s && s.folder === folder && s.query === query() && s.field === field();
  $('search-status').hidden = !query() || (query().length < 2 && !own);
  if ($('search-status').hidden) return;
  const where = folderInfo()?.name;
  if (own && s.status === 'error') $('search-status').textContent = `A pesquisa falhou: ${s.error}`;
  else if (own && s.status === 'ok') {
    const n = s.messages.length;
    $('search-status').textContent = `${s.more ? 'Mais de ' : ''}${n} ${n === 1 ? 'encontrada' : 'encontradas'} em ${where}.${s.warning ? ` ${s.warning}` : ''}`;
  } else $('search-status').textContent = `A procurar em toda a pasta ${where}…`;
}

function renderAttachments(attachments) {
  const key = `${folder}/${selected.at(-1)}`;
  $('m-attachments').hidden = !attachments.length;
  const count = attachments.length;
  $('m-attachments').querySelector('span').textContent = `${count} ${count === 1 ? 'anexo' : 'anexos'}`;
  $('btn-save-all').hidden = count < 2;
  $('btn-save-all').disabled = saving.has(`${key}/null`);
  $('btn-save-all').textContent = saving.has(`${key}/null`) ? 'A guardar…' : 'Guardar todos…';
  $('attachments').replaceChildren(...attachments.map((a, i) => {
    const b = el('button');
    const busy = saving.has(`${key}/${i}`);
    b.disabled = busy;
    b.title = `Guardar ${a.name}`;
    b.append(icon('save'), el('span', '', a.name), el('small', '', busy ? 'A guardar…' : a.size));
    b.onclick = () => saveAttachments(i);
    const li = el('li');
    li.append(b);
    return li;
  }));
}

function renderReader() {
  const many = selected.length > 1;
  const id = selected.at(-1);
  const m = !many && message(id);

  for (const b of ['btn-remove', 'btn-spam', 'btn-read']) $(b).disabled = !selected.length;
  for (const b of ['btn-reply', 'btn-reply-all', 'btn-forward']) $(b).disabled = !canAnswer();
  const label = (b, text, title) => {
    $(b).querySelector('span').textContent = text;
    $(b).setAttribute('aria-label', title);
    $(b).title = title;
  };
  label('btn-spam', isSpamFolder() ? 'Não é spam' : 'Spam', isSpamFolder() ? 'Não é spam (⇧⌘J)' : 'Marcar como spam (⇧⌘J)');
  label('btn-read', anyUnread() ? 'Lida' : 'Não lida', `Marcar como ${anyUnread() ? 'lida' : 'não lida'} (⇧⌘U)`);

  $('message').hidden = !m;
  $('empty').hidden = Boolean(m);
  if (!m) {
    $('empty').textContent = many ? `${selected.length} mensagens selecionadas` : 'Nenhuma mensagem selecionada';
    return;
  }

  const body = shown?.key === `${folder}/${id}` ? shown.body : null;
  $('m-subject').textContent = m.subject || '(sem assunto)';
  $('m-from').textContent = sender(m);
  $('m-email').textContent = m.from.name && m.from.email ? `<${m.from.email}>` : '';
  $('m-date').textContent = body?.fullDate || m.date;
  const names = (people) => people.map((p) => p.name || p.email).filter(Boolean).join(', ');
  $('m-to').textContent = body
    ? [names(body.to) && `Para: ${names(body.to)}`, names(body.cc) && `Cc: ${names(body.cc)}`].filter(Boolean).join(' · ')
    : '';
  renderAttachments(body?.attachments || []);
  $('m-loading').hidden = Boolean(body);
  $('m-loading').textContent = shown?.error || 'A abrir…';
  $('m-body').hidden = !body;
}

// ---------- Corpo da mensagem ----------
// O HTML do e-mail é mostrado num iframe sem scripts. As imagens remotas só carregam a pedido,
// porque avisam o remetente de que a mensagem foi aberta.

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

  let blocked = 0;
  for (const node of doc.querySelectorAll('[htmlimgblocked]')) {
    const src = node.getAttribute('htmlimgblocked');
    if (!/^(https?:)?\/\//i.test(src)) continue;
    blocked++;
    if (!showImages) continue;
    if (node.tagName === 'IMG' || node.hasAttribute('src')) node.setAttribute('src', src);
    else if (node.hasAttribute('background')) node.setAttribute('background', src);
    else node.style.backgroundImage = `url("${src.replace(/["\\]/g, encodeURIComponent)}")`;
  }
  for (const img of doc.querySelectorAll('img')) {
    const src = img.getAttribute('src') || '';
    const remote = /^(https?:)?\/\//i.test(src);
    if (remote && !showImages) blocked++;
    // Imagens embutidas vêm como anexos do webmail, que a app não descarrega.
    if (!/^data:/i.test(src) && !(remote && showImages)) img.remove();
  }
  const isHtml = body.parts.length > 0;
  const csp = `default-src 'none'; style-src 'unsafe-inline'; img-src data:${showImages ? ' https: http:' : ''}`;
  const css = isHtml
    ? 'html{background:#fff;color:#111;color-scheme:light}'
    : ':root{color-scheme:light dark}body{white-space:normal;max-width:78ch}';
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}"><base target="_blank">
<style>${css}body{margin:18px 22px;font:14px/1.55 -apple-system,system-ui,sans-serif;overflow-wrap:anywhere}img{max-width:100%;height:auto}pre{white-space:pre-wrap;font:inherit}</style>
</head><body>${doc.body.innerHTML}</body></html>`;
  return { html, blocked, isHtml };
}

function showBody(images = false) {
  const { html, blocked, isHtml } = buildDocument(shown.body, images);
  const frame = $('m-body');
  frame.classList.toggle('paper', isHtml);
  frame.onload = () => frame.contentDocument?.addEventListener('keydown', onKey);
  frame.srcdoc = html;
  $('m-images').hidden = images || !blocked;
}

async function openMessage(id) {
  const key = `${folder}/${id}`;
  const where = folder;
  shown = { key, body: null };
  $('m-images').hidden = true;
  renderReader();
  const res = await api.body(where, id);
  if (shown?.key !== key) return;
  if (!res.ok) { shown.error = res.error; renderReader(); return; }
  shown.body = res.body;
  showBody();
  renderReader();
  if (message(id)?.unread) {
    const r = await api.setRead(where, [id], true);
    if (!r.ok) toast(`Não foi possível marcar como lida: ${r.error}`, true);
  }
}

// ---------- Ações ----------

function openFolder(id) {
  folder = id;
  selected = [];
  shown = null;
  clearTimeout(searchTimer);
  $('search').value = '';
  $('messages').scrollTop = 0;
  render();
  api.openFolder(id);
}

async function sync() {
  $('btn-sync').classList.add('busy');
  await api.sync();
  $('btn-sync').classList.remove('busy');
}

function select(id, { toggle = false, range = false } = {}) {
  const ids = visible().map((m) => m.id);
  if (range && anchor && ids.includes(anchor)) {
    const [a, b] = [ids.indexOf(anchor), ids.indexOf(id)].sort((x, y) => x - y);
    selected = ids.slice(a, b + 1);
  } else if (toggle) {
    selected = selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id];
    anchor = id;
  } else {
    selected = id ? [id] : [];
    anchor = id;
  }
  renderList();
  renderReader();
  document.querySelector(`.msg[data-id="${CSS.escape(id || '')}"]`)?.scrollIntoView({ block: 'nearest' });
  if (selected.length === 1) openMessage(selected[0]);
}

const anyUnread = () => visible().some((m) => selected.includes(m.id) && m.unread);

async function moveAway(call, done) {
  if (!selected.length) return;
  const ids = [...selected];
  const shownIds = visible().map((m) => m.id);
  const rest = shownIds.filter((id) => !ids.includes(id));
  const last = Math.max(...ids.map((id) => shownIds.indexOf(id)));
  const move = { folder, ids, next: shownIds.slice(last + 1).find((id) => rest.includes(id)) || rest.at(-1) };
  leaving = move;
  const res = await call(folder, ids);
  // Se correu bem, a lista já sem estas mensagens pode ainda vir a caminho.
  if (!res.ok && leaving === move) leaving = null;
  if (res.cancelled) return;
  if (res.ok) toast(done(ids.length)); else toast(res.error, true);
}

/** Tal como no Mail: quando as mensagens saem da lista, abre a seguinte sem esperar pelo servidor. */
function selectAfterMove() {
  if (!leaving || leaving.folder !== folder) return;
  if (visible().some((m) => leaving.ids.includes(m.id))) return;
  const { next } = leaving;
  leaving = null;
  if (next && !selected.length) select(next);
}

/** Procura no webmail, na pasta inteira. Sem texto, volta à lista normal. */
function search() {
  clearTimeout(searchTimer);
  api.search(folder, field(), query());
}

async function toggleOrder() {
  $('btn-order').disabled = true;
  $('messages').scrollTop = 0;
  const res = await api.setOrder(folder, order() === 'desc' ? 'asc' : 'desc');
  $('btn-order').disabled = false;
  if (!res.ok) toast(res.error, true);
}

async function saveAttachments(index) {
  const id = selected.at(-1);
  const key = `${folder}/${id}/${index}`;
  if (saving.has(key)) return;
  saving.add(key);
  renderReader();
  const res = await api.saveAttachments(folder, id, index);
  saving.delete(key);
  renderReader();
  if (res.cancelled) return;
  if (res.ok) toast(res.count === 1 ? `"${res.name}" guardado em ${res.folder}.` : `${res.count} anexos guardados em ${res.folder}.`, false, api.revealSaved);
  else toast(res.error, true);
}

/** Responde-se a uma mensagem de cada vez; um rascunho acaba-se no webmail. */
const canAnswer = () => selected.length === 1 && folderInfo()?.kind !== 'drafts';
const answer = (type) => { if (canAnswer()) api.compose({ type, folder, id: selected[0] }); };

const plural = (n, one, many) => (n === 1 ? one : `${n} ${many}`);

const actions = {
  remove: () => {
    const forever = ['trash', 'spam'].includes(folderInfo()?.kind);
    return moveAway(api.remove, (n) => (forever
      ? plural(n, 'Mensagem apagada de vez no webmail.', 'mensagens apagadas de vez no webmail.')
      : plural(n, 'Mensagem movida para o Lixo do webmail.', 'mensagens movidas para o Lixo do webmail.')));
  },
  spam: () => {
    if (selected.length > MAX_SPAM) { toast(`O SAPO só aceita ${MAX_SPAM} mensagens de cada vez.`, true); return null; }
    const isSpam = !isSpamFolder();
    return moveAway((f, ids) => api.reportSpam(f, ids, isSpam), (n) => (isSpam
      ? plural(n, 'Mensagem marcada como spam no webmail.', 'mensagens marcadas como spam no webmail.')
      : plural(n, 'Mensagem devolvida à Caixa de Entrada.', 'mensagens devolvidas à Caixa de Entrada.')));
  },
  'toggle-read': async () => {
    if (!selected.length) return;
    const res = await api.setRead(folder, [...selected], anyUnread());
    if (!res.ok) toast(res.error, true);
  },
  webmail: () => api.openWebmail(folder, selected.length === 1 ? selected[0] : null),
  reply: () => answer('reply'),
  reply_all: () => answer('reply_all'),
  forward: () => answer('forward'),
  search: () => $('search').select(),
  settings: () => openSettings(),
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

/** A palavra-passe guardada nunca volta para esta janela: só se sabe que existe. */
function showCredentials(s) {
  $('cred-user').value = s.user || '';
  $('cred-pass').value = '';
  $('cred-pass').placeholder = s.user ? '•••••••• (guardada)' : '';
  $('cred-forget').hidden = !s.user;
  const problem = {
    rejected: 'O SAPO não aceitou estes dados. Escreva-os de novo para voltarem a ser usados.',
    extra: 'O SAPO pediu mais uma confirmação (código ou imagem). Entre uma vez à mão para voltarem a ser usados.',
  }[s.loginBlock];
  $('cred-state').classList.toggle('error', Boolean(problem));
  $('cred-state').textContent = problem || (s.user
    ? 'Guardados e cifrados com o Porta-chaves do macOS. São usados quando o SAPO pedir para entrar.'
    : 'Opcional. Ficam cifrados com o Porta-chaves do macOS e só são escritos na página de login do SAPO.');
}

async function saveCredentials() {
  const s = await api.saveCredentials($('cred-user').value, $('cred-pass').value);
  if (!s.error) { showCredentials(s); return; }
  $('cred-state').classList.add('error');
  $('cred-state').textContent = s.error;
}

async function openSettings() {
  const s = await api.settings();
  showSettings(s);
  showCredentials(s);
  if (!$('settings').open) $('settings').showModal();
}

const changeSetting = async (patch) => showSettings(await api.changeSettings(patch));

function toast(text, isError = false, reveal = null) {
  const t = $('toast');
  t.querySelector('span').textContent = text;
  t.querySelector('button').hidden = !reveal;
  t.querySelector('button').onclick = reveal;
  t.classList.toggle('error', isError);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, isError || reveal ? 8000 : 3500);
}

function onKey(e) {
  if ($('settings').open) return;
  if (e.target?.tagName === 'INPUT' || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); actions.remove(); return; }
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (!step || e.currentTarget !== document) return;
  e.preventDefault();
  const ids = visible().map((m) => m.id);
  const at = ids.indexOf(selected.at(-1));
  const next = ids[at < 0 ? 0 : Math.min(ids.length - 1, Math.max(0, at + step))];
  if (next) select(next, { range: e.shiftKey });
}

// ---------- Ligações ----------

$('messages').addEventListener('click', (e) => {
  const row = e.target.closest('.msg');
  if (row) select(row.dataset.id, { toggle: e.metaKey || e.ctrlKey, range: e.shiftKey });
});
$('messages').addEventListener('dblclick', (e) => { if (e.target.closest('.msg')) actions.webmail(); });
$('search').addEventListener('input', () => {
  render();
  clearTimeout(searchTimer);
  if (query().length === 1) return;
  searchTimer = setTimeout(search, query() ? 700 : 0);
});
$('search').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') search();
  if (e.key === 'Escape') { $('search').value = ''; render(); search(); }
});
document.querySelectorAll('[name=field]').forEach((r) => r.addEventListener('change', () => { render(); if (query()) search(); }));
$('btn-order').onclick = toggleOrder;
$('btn-sync').onclick = sync;
$('btn-compose').onclick = () => api.compose();
$('btn-settings').onclick = openSettings;
$('set-close').onclick = () => $('settings').close();
$('settings').addEventListener('close', () => { $('cred-pass').value = ''; });
$('cred-save').onclick = saveCredentials;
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
$('btn-read').onclick = actions['toggle-read'];
$('btn-web').onclick = actions.webmail;
$('btn-save-all').onclick = () => saveAttachments(null);
$('btn-images').onclick = () => showBody(true);
document.addEventListener('keydown', onKey);

api.onState((s) => { state = s; render(); selectAfterMove(); });
api.onToast((text) => toast(text));
api.onCommand((name) => {
  if ($('settings').open) return;
  // Na caixa de pesquisa, ⌘⌫ limpa o texto; não pode apagar a mensagem selecionada.
  if (name === 'remove' && document.activeElement === $('search')) {
    $('search').value = '';
    render();
    search();
    return;
  }
  actions[name]?.();
});
api.onOpenMessage((where, id) => {
  if (folder !== where) openFolder(where);
  select(id);
});
api.state().then((s) => { state = s; render(); });

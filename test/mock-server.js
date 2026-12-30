'use strict';
// Servidor de teste que imita o protocolo do webmail v7 do SAPO (login noutra origem, token,
// viewport, showMessage, deleteMessages, moveMessages, reportSpam, flagMessages). Só é usado nos testes.
const http = require('node:http');
const { FOLDER } = require('../src/sapo-client');

const TOKEN = 'tok-123';

function seed() {
  const html = (inner) => ({ msgtext: '<div class="mimeStatusMessageTable">Imagens bloqueadas.</div><div class="mimePartData"><iframe id="htmldata_1"></iframe></div>', md: [['html', 'htmldata_1', inner]] });
  const inbox = {
    101: { subject: 'Orçamento da cozinha', from: ['Marta Nogueira', 'marta@exemplo.pt'], date: '18/12/2026', flags: ['\\seen'], ...html('<html><head><style>p{color:#333}</style></head><body><p>Olá,</p><p>Segue o orçamento revisto para a cozinha, já com a bancada em pedra que pediu na última visita.</p><p>O prazo de entrega é de quatro semanas a contar da confirmação.</p><p>Qualquer dúvida, diga.</p><p>Marta</p></body></html>'), atc: ['Orçamento cozinha.pdf', 'planta.png'] },
    102: { subject: 'Reunião de condomínio & contas', from: ['Administração do Prédio', 'condominio@exemplo.pt'], date: '21/12/2026', flags: ['unseen'], msgtext: '<div class="fixed mimePartData">Caros condóminos,<br /><br />A assembleia anual fica marcada para 14 de janeiro, às 21h00, na sala comum.<br />Ordem de trabalhos em baixo.<br /><br />1. Contas de 2026<br />2. Obras na fachada<br /><br />Com os melhores cumprimentos,<br />A Administração</div>' },
    103: { subject: 'Ganhou um prémio!!!', from: ['Sorteio', 'premio@duvidoso.example'], date: '27/12/2026', flags: ['unseen'], ...html('<body><div style="display:none">preheader escondido</div><p>Parabéns! Foi selecionado para receber um prémio. Clique já no botão para o levantar antes que expire.</p><img htmlimgblocked="https://duvidoso.example/pixel.gif" src="spacer.gif"><script>document.title="mau"</script></body>') },
    104: { subject: 'Fatura de dezembro', from: ['Águas do Concelho', 'faturas@exemplo.pt'], date: '28/12/2026', flags: ['unseen', 'attach'], ...html('<body><table><tr><td><h2 style="color:#0a5a8a">A sua fatura está disponível</h2></td></tr><tr><td><p>Valor a pagar: <b>23,41 €</b>, até 15 de janeiro. O pagamento por débito direto é feito automaticamente.</p><p><a href="https://exemplo.pt/fatura">Consultar a fatura</a></p></td></tr></table></body>'), atc: ['../fatura:12.pdf'], cc: ['Contabilidade', 'contas@exemplo.pt'] },
    105: { subject: '', from: ['', 'joao@exemplo.pt'], date: '09:12', flags: ['unseen'], msgtext: '<div class="fixed mimePartData">Consegues ligar-me logo à tarde? É sobre o fim de semana.</div>' },
  };
  return { [FOLDER.inbox]: inbox, [FOLDER.spam]: {}, [FOLDER.trash]: {}, [FOLDER.sent]: {}, [FOLDER.drafts]: {}, RmFtaWxpYQ: {} };
}

function createMock({ honourPeek = true } = {}) {
  const st = { folders: seed(), sessions: new Set(), sso: false, calls: [], failNext: null, next: 500, down: false, sort: {}, virtual: {}, nonce: {}, ignoreSliceStart: false,
    identities: [{ id: 'a1', fullname: 'Utilizador Teste', from_addr: 'utilizador@sapo.pt', bcc_addr: [], signature_html: '<p><b>Utilizador Teste</b><br>Lisboa</p>', default: true }],
    password: 'segredo', logins: [], captcha: false,
    embedded: { 2: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64') },
    uploads: {}, replies: {}, forwardMode: 'attach', sent: [], drafts: [], sendMode: null };
  const unread = () => Object.fromEntries(Object.entries(st.folders).map(([k, v]) => [k, Object.values(v).filter((m) => !m.flags.includes('\\seen')).length]));
  const addr = ([p, b]) => ({ p, b, v: p ? `${p} <${b}>` : b });
  const text = (m) => [m.subject, ...m.from, ...(m.cc || []), m.msgtext, ...(m.md || []).flat()].join(' ').toLowerCase();
  const MATCH = {
    all: (m, q) => text(m).includes(q),
    recip: (m, q) => ['utilizador@sapo.pt', ...(m.cc || [])].join(' ').toLowerCase().includes(q),
    from: (m, q) => m.from.join(' ').toLowerCase().includes(q),
  };
  // Pastas virtuais: os ids são refeitos a cada listagem, tal como podem ser no SAPO.
  const listing = (view) => {
    const { sortby = 1, sortdir = 1 } = st.sort[view] || {};
    const by = (a, b) => (sortby === 7 ? a[1].subject.localeCompare(b[1].subject) : a[0] - b[0]) * (sortdir ? -1 : 1);
    const v = st.virtual[view];
    if (!v) return Object.entries(st.folders[view]).sort(by);
    const found = Object.entries(st.folders[v.folder]).filter(([, m]) => MATCH[v.field](m, v.q.toLowerCase())).sort(by);
    v.ids = Object.fromEntries(found.map(([uid], i) => [i + 1, uid]));
    return found.map(([, m], i) => [i + 1, m]);
  };
  const viewport = (view, slice = '1:50') => {
    const all = listing(view);
    const [from, to] = slice.split(':').map(Number);
    const start = st.ignoreSliceStart ? 1 : from;
    const rows = all.slice(start - 1, to);
    const { sortby = 1, sortdir = 1 } = st.sort[view] || {};
    return {
      view, cacheid: `c${st.next}`, totalrows: all.length, data_reset: true, metadata: { sortby, sortdir },
      rowlist: Object.fromEntries(rows.map(([id], i) => [id, start + i])),
      data: Object.fromEntries(rows.map(([id, m]) => [id, { subject: m.subject, from: [addr(m.from)], date: m.date, size: '4 KB', flag: m.flags }])),
    };
  };
  const expand = (s) => s.split(',').flatMap((r) => { const [a, b = a] = r.split(':').map(Number); return Array.from({ length: b - a + 1 }, (_, i) => String(a + i)); });
  const move = (from, to, ids) => ids.forEach((id) => {
    if (to) st.folders[to][++st.next] = st.folders[from][id];
    delete st.folders[from][id];
  });

  let webBase; let ssoBase;
  const body = async (req) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const type = req.headers['content-type'] || '';
    if (type.startsWith('multipart/')) return Object.fromEntries(await new Response(raw, { headers: { 'content-type': type } }).formData());
    return Object.fromEntries(new URLSearchParams(raw.toString()));
  };
  const cookie = (req) => /websess=([^;]+)/.exec(req.headers.cookie || '')?.[1];

  const web = http.createServer(async (req, res) => {
    const url = new URL(req.url, webBase);
    const json = (o, headers = {}) => { res.writeHead(200, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(o)); };
    if (st.down) { req.socket.destroy(); return; }
    const authed = st.sessions.has(cookie(req));
    if (url.pathname === '/checkin/login.php') {
      if (!authed) {
        // Tal como no SAPO: a um pedido XHR responde 302 sem Location, só com o cabeçalho próprio.
        const to = `${ssoBase}/Login.do`;
        res.writeHead(302, req.headers['x-requested-with'] ? { 'x-ptmail-location': to } : { location: to });
        res.end(); return;
      }
      if (req.headers['x-requested-with']) { res.writeHead(200, { 'x-pt-ss': 'hash1' }); res.end(); return; }
      res.writeHead(302, { location: '/v7/' }); res.end(); return;
    }
    if (url.pathname === '/acs') {
      const s = `s${Math.random()}`; st.sessions.add(s);
      res.writeHead(302, { 'set-cookie': `websess=${s}; path=/; HttpOnly; SameSite=Lax`, location: '/v7/' }); res.end(); return;
    }
    if (url.pathname === '/v7/') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<title>SAPO Mail</title><h1>Webmail (teste)</h1>'); return; }
    if (url.pathname === '/v7/imp/download.php') {
      const [f, id, i, nonce] = ['mailbox', 'buid', 'id', 't'].map((k) => url.searchParams.get(k));
      if (!authed || st.nonce[`${f}/${id}`] !== Number(nonce)) { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<h1>Erro</h1>'); return; }
      const data = Buffer.from(`conteúdo de ${st.folders[f][id].atc[i]}`);
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': data.length, 'content-disposition': 'attachment' });
      res.end(data); return;
    }
    if (url.pathname === '/v7/imp/view.php') {
      // Partes embutidas de uma mensagem. Sem elas, o webmail responde com uma página de erro.
      const data = authed && st.embedded[url.searchParams.get('id')];
      res.writeHead(200, { 'content-type': data ? 'image/png' : 'text/html' }); res.end(data || '<h1>Erro</h1>'); return;
    }
    const p = await body(req);
    const redirect = () => json({ response: { success: false, results: { redirect: `${webBase}/checkin/login.php` }, messages: { error: 'server_error' } } }, { 'X-PTMAIL-LOCATION': `${webBase}/checkin/login.php` });
    if (!authed) { redirect(); return; }
    if (url.pathname === '/v7/webmail.php') {
      json({ response: { success: true, results: { server: { security: { csrf_token: TOKEN }, account: { shash: 'hash1', name: 'utilizador@sapo.pt', alias: [], identities: st.identities, cos: { max_rcpt: 150 } } } } } }); return;
    }
    const action = url.pathname === '/v7/imp/basic.php' ? 'search' : url.pathname.replace('/v7/services.php/imp/', '');
    st.calls.push({ action, ...p });
    // As mensagens em composição pertencem à sessão: noutra sessão, o mesmo id começa vazio.
    const own = (id) => `${cookie(req)}/${id}`;
    if (action === 'addAttachment') {
      // Como no PHP: precisa do tamanho declarado; os anexos ficam guardados na sessão até ao envio.
      if (p.token !== TOKEN || !req.headers['content-length'] || req.headers['transfer-encoding']) { redirect(); return; }
      if (st.failNext === action) { st.failNext = null; json({ response: { action, success: 0 }, msgs: [{ type: 'horde.error', message: 'Ficheiro recusado.' }] }); return; }
      const f = p['file_upload[]'];
      (st.uploads[own(p.composeCache)] ||= []).push({ num: ++st.next, name: f.name, type: f.type, data: Buffer.from(await f.arrayBuffer()) });
      json({ response: { action, success: 1, file_id: Number(p.file_id) }, tasks: { 'imp:compose': { cacheid: p.composeCache, hmac: 'hmac1' }, 'imp:compose-atc': [{ num: 1, name: f.name }] }, msgs: [{ type: 'horde.success', message: 'Anexado.' }] });
      return;
    }
    if (p.token !== TOKEN || req.headers['x-requested-with'] !== 'XMLHttpRequest') { redirect(); return; }
    if (st.failNext === action) { st.failNext = null; json({ response: false, msgs: [{ type: 'horde.error', message: 'Operação indisponível.' }] }); return; }
    if (action === 'sendMessage' || action === 'saveDraft') {
      const all = (field) => Object.keys(p).filter((k) => k.startsWith(`${field}[`)).map((k) => p[k]);
      const m = { to: all('to'), cc: all('cc'), bcc: all('bcc'), subject: p.subject, html: p.message, identity: p.identity, files: st.uploads[own(p.composeCache)] || [], hmac: p.composeHmac, inReplyTo: st.replies[own(p.composeCache)] };
      const mode = action === 'sendMessage' ? st.sendMode : null;
      const refuse = (type, message) => json({ response: { action, success: 0 }, msgs: [{ type, message }] });
      if (mode === 'refuse') { refuse('horde.error', 'Limite de envio atingido.'); return; }
      if (mode === 'lost-unsent') { req.socket.destroy(); return; }
      delete st.uploads[own(p.composeCache)];
      const [origin, kind] = m.inReplyTo || [];
      if (action === 'sendMessage' && origin) origin.flags = [...origin.flags, kind === 'forward' ? '$forwarded' : '\\answered'];
      st[action === 'sendMessage' ? 'sent' : 'drafts'].push(m);
      const target = st.folders[action === 'sendMessage' ? FOLDER.sent : FOLDER.drafts];
      const store = () => { target[++st.next] = { subject: m.subject, from: [m.to[0] || '', m.to[0] || ''], date: '29/12/2026', flags: ['\\seen'], msgtext: m.html }; };
      if (mode !== 'lost-hidden') store();
      if (mode === 'lost' || mode === 'lost-hidden') { req.socket.destroy(); return; }
      json({ response: { action, success: 1 }, tasks: {}, msgs: [{ type: mode === 'warn' ? 'horde.warning' : 'horde.success', message: mode === 'warn' ? 'Não foi guardada cópia.' : 'Enviada.' }] });
      return;
    }
    if (action === 'search') {
      const [{ t, v }] = JSON.parse(p.criteria_form);
      const view = `pesquisa${++st.next}`;
      st.virtual[view] = { folder: JSON.parse(p.mboxes_form).mbox[0], field: t, q: v };
      json({ response: { success: true, results: { search_mbox: view } } }); return;
    }
    const vp = p.viewport ? JSON.parse(p.viewport) : {};
    if (action === 'viewport') {
      if (vp.qsearch) st.virtual[p.view] = { folder: vp.qsearchmbox, field: vp.qsearchfield, q: vp.qsearch };
      if (vp.sortby) st.sort[p.view] = { sortby: vp.sortby, sortdir: vp.sortdir };
      if (!st.folders[p.view] && !st.virtual[p.view]) { json({ response: false, msgs: [{ type: 'horde.error', message: 'Pasta inexistente.' }] }); return; }
    }
    // Nas pastas virtuais, converte os ids temporários nos verdadeiros.
    const virtual = st.virtual[p.view];
    const real = virtual ? virtual.folder : p.view;
    const f = st.folders[real];
    const ids = (p.buid ? expand(p.buid) : []).map((id) => (virtual ? virtual.ids[id] : id));
    if (action === 'getReplyData' || action === 'ptGetForwardData') {
      const m = f?.[ids[0]];
      if (!m) { json({ response: false, msgs: [{ type: 'horde.error', message: 'Mensagem inexistente.' }] }); return; }
      const forward = action === 'ptGetForwardData';
      const cacheid = `c${++st.next}`;
      st.replies[own(cacheid)] = [m, forward ? 'forward' : 'reply'];
      const files = forward && st.forwardMode === 'attach' ? (m.atc || []).map((name) => ({ num: ++st.next, name, type: 'application/pdf', data: Buffer.from(`conteúdo de ${name}`) })) : [];
      st.uploads[own(cacheid)] = files;
      const to = p.type === 'reply_auto' ? [{ e: 'destino@exemplo.pt', v: 'destino@exemplo.pt' }] : [{ e: m.from[1], p: m.from[0], v: `${m.from[0]} <${m.from[1]}>` }];
      const text = m.msgtext + (m.md || []).map((x) => x[2] || '').join('');
      json({ response: true, tasks: {
        'imp:compose': { cacheid, hmac: `h-${cacheid}` },
        'imp:compose-data': {
          subject: `${forward ? 'Fwd' : 'Re'}: ${m.subject}`, identity: 0,
          body: `<p>${forward ? 'Mensagem reencaminhada de' : 'Citando'} ${m.from[0]}:</p><blockquote>${text}<img src="https://seguimento.example/pixel.gif"></blockquote>`,
          ...(forward ? {} : { addr: { to, cc: p.type === 'reply_all' && m.cc ? [{ v: `${m.cc[0]} <${m.cc[1]}>` }] : [], bcc: [] } }),
        },
        ...(files.length ? { 'imp:compose-atc': files.map((x) => ({ num: x.num, name: x.name, rawSize: x.data.length, size: '1 KB' })) } : {}),
      } }); return;
    }
    if (action === 'deleteAttach') {
      const list = st.uploads[own(p.imp_compose)] || [];
      const gone = JSON.parse(p.atc_indices).filter((n) => list.some((x) => x.num === n));
      st.uploads[own(p.imp_compose)] = list.filter((x) => !gone.includes(x.num));
      json({ response: true, tasks: {}, msgs: gone.length ? [] : [{ type: 'horde.error', message: 'Anexo não retirado.' }] }); return;
    }
    if (action === 'listmailboxesApi') {
      json({ response: true, tasks: { 'imp:mailbox': { a: [{ m: FOLDER.inbox, l: 'Inbox' }, { m: 'RmFtaWxpYQ', l: 'Família', t: 'Família' }] }, 'imp:poll': unread() } });
    } else if (action === 'viewport') {
      json({ response: true, tasks: { 'imp:viewport': viewport(p.view, vp.slice) } });
    } else if (action === 'showMessage') {
      const m = f[ids[0]];
      if (!(p.peek === '1' && honourPeek)) m.flags = ['\\seen', ...m.flags.filter((x) => x !== 'unseen')];
      const nonce = st.nonce[`${real}/${ids[0]}`] = ++st.next;
      const file = (name, i) => ({ id: i, description_raw: name, size: '12 KB', download_url: `imp/download.php?actionID=download_attach&id=${i}&buid=${ids[0]}&mailbox=${real}&t=${nonce}` });
      const own = [FOLDER.sent, FOLDER.drafts].includes(real);
      const me = ['Utilizador Teste', 'utilizador@sapo.pt'];
      json({ response: true, tasks: { 'imp:message': [{ mbox: p.view, buid: Number(p.buid), data: {
        msgtext: m.msgtext, md: m.md, from: { addr: [addr(own ? me : m.from)] }, to: { addr: own ? [addr(m.from)] : (m.to || [me]).map(addr) },
        fulldate: `[${m.date} 10:00]`, cc: m.cc && { addr: [addr(m.cc)] }, atc: m.atc ? { list: m.atc.map(file) } : undefined } }] } });
    } else if (action === 'deleteMessages') {
      move(real, [FOLDER.trash, FOLDER.spam].includes(real) ? null : FOLDER.trash, ids);
      json({ response: true, tasks: { 'imp:viewport': viewport(p.view) } });
    } else if (action === 'moveMessages') {
      move(real, p.mboxto, ids);
      json({ response: true, tasks: { 'imp:viewport': viewport(p.view) } });
    } else if (action === 'reportSpam') {
      move(real, p.spam === '1' ? FOLDER.spam : FOLDER.inbox, ids);
      json({ response: true, tasks: { 'imp:viewport': viewport(p.view) } });
    } else if (action === 'flagMessages') {
      ids.forEach((id) => { f[id].flags = [p.add === '1' ? '\\seen' : 'unseen', ...f[id].flags.filter((x) => x !== '\\seen' && x !== 'unseen')]; });
      json({ response: true, tasks: { 'imp:flag': [] } });
    } else { res.writeHead(404); res.end(); }
  });

  const sso = http.createServer(async (req, res) => {
    // Dois passos, como em login.sapo.pt: o botão só fica ativo depois de se escrever.
    const p = req.method === 'POST' ? await body(req) : {};
    if (p.username !== undefined) st.logins.push(p.pwd === undefined ? 'utilizador' : 'palavra-passe');
    if (st.sso || (p.pwd && p.pwd === st.password)) { st.sso = true; res.writeHead(302, { location: `${webBase}/acs` }); res.end(); return; }
    const page = (fields) => `<title>SAPO Login</title><form method="post">${fields}<button type="submit" disabled>Continuar</button></form>
      <script>document.addEventListener('input', () => { document.querySelector('button').disabled = false; });</script>`;
    res.writeHead(200, { 'content-type': 'text/html' });
    if (st.captcha && p.username) { res.end(page('<input id="widget_captcha_code" name="captcha">')); return; }
    res.end(page(p.username
      ? `<input type="hidden" name="username" value="${p.username}">${p.pwd ? '<p>Dados errados</p>' : ''}<input name="pwd" type="password">`
      : '<input name="username" autocomplete="username"><input name="pwd_hidden" type="password" style="display:none" autocomplete="current-password">'));
  });

  const listen = (s, host) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(`http://${host}:${s.address().port}`)));
  return {
    state: st,
    async start() { webBase = await listen(web, 'localhost'); ssoBase = await listen(sso, '127.0.0.1'); this.base = webBase; this.sso = ssoBase; return webBase; },
    stop() { web.closeAllConnections(); sso.closeAllConnections(); web.close(); sso.close(); },
    /** Renumera os resultados de pesquisa, como quando o webmail volta a listar a pasta virtual. */
    renumber() { Object.keys(st.virtual).forEach(listing); },
    newSession() { st.sessions.add('direct'); return 'websess=direct'; },
  };
}

module.exports = { createMock };

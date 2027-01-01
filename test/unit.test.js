'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { toParagraphs, snippet } = require('../src/excerpt');
const { SapoClient, FOLDER, toSequence } = require('../src/sapo-client');
const { Mailbox } = require('../src/mailbox');
const { timestamp } = require('../src/search');
const { safeName, freeName, saveResponse, explain } = require('../src/storage');
const { Unsent } = require('../src/unsent');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseRecipients, toHtml, buildMessage, describeFile } = require('../src/compose');
const { createMock } = require('./mock-server');
const { AutoLogin } = require('../src/auto-login');

async function setup(t, { mock: mockOpts, cache, signedIn = true } = {}) {
  const mock = createMock(mockOpts);
  const base = await mock.start();
  t.after(() => mock.stop());
  let cookie = signedIn ? mock.newSession() : '';
  const log = [];
  const client = new SapoClient({
    base, log: (l) => log.push(l),
    fetch: (url, init) => fetch(url, { ...init, headers: { ...init.headers, cookie } }),
  });
  const box = new Mailbox(client, cache, { prefetchDelay: 1, confirmWaits: [1, 5] });
  return { mock, client, box, log, setCookie: (c) => { cookie = c; } };
}
const inboxIds = (m) => Object.keys(m.state.folders[FOLDER.inbox]).map(String);
const until = async (fn) => { for (let i = 0; i < 300; i++) { if (fn()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail('tempo esgotado'); };

test('sequências de ids', () => {
  assert.equal(toSequence(['7', '1', '2', '3']), '1:3,7');
  assert.equal(toSequence([5]), '5');
});

test('excerto: junta partes HTML, ignora texto escondido, scripts e avisos do webmail', () => {
  const html = '<div class="mimeStatusMessageTable">Imagens bloqueadas</div><iframe id="a"></iframe>';
  const parts = [{ id: 'a', html: '<style>x{}</style><div style="display:none">oculto<img></div><p>Um&nbsp;&amp; dois</p>\u200b<p>Três<br>quatro</p><script>mau()</script>' }];
  assert.deepEqual(toParagraphs(html, parts), ['Um & dois', 'Três\nquatro']);
  assert.equal(snippet(html, parts), 'Um & dois Três quatro');
  assert.deepEqual(toParagraphs('A<br /><br />B<br>C'), ['A', 'B\nC']);
  const long = snippet(`<p>${'palavra '.repeat(100)}</p>`);
  assert.ok(long.length <= 221 && long.endsWith('palavra…'));
});

test('lista por ordem, com assunto, remetente e estado', async (t) => {
  const { box } = await setup(t);
  assert.equal(await box.sync(), true);
  const { messages, total } = box.lists[FOLDER.inbox];
  assert.deepEqual(messages.map((m) => m.id), ['105', '104', '103', '102', '101']);
  assert.equal(total, 5);
  assert.equal(messages[3].subject, 'Reunião de condomínio & contas');
  assert.equal(messages[1].attachments, true);
  assert.equal(messages[4].unread, false);
  assert.equal(box.unread[FOLDER.inbox], 4);
  assert.equal(box.folders.at(-1).name, 'Família');
  assert.equal(box.account.email, 'utilizador@sapo.pt');
});

test('leitura em segundo plano traz o corpo completo sem marcar como lida', async (t) => {
  const { box, mock } = await setup(t);
  await box.sync();
  await until(() => Object.keys(box.snippets).length === 5);
  assert.equal(box.peek, 'ok');
  assert.ok(!mock.state.folders[FOLDER.inbox][104].flags.includes('\\seen'));
  const { body } = await box.body(FOLDER.inbox, '101');
  assert.match(body.parts[0].html, /Marta/);
  assert.deepEqual(body.attachments.map((a) => a.name), ['Orçamento cozinha.pdf', 'planta.png']);
});

test('se o servidor marcar como lida ao espreitar, repõe e deixa de o fazer', async (t) => {
  const { box, mock } = await setup(t, { mock: { honourPeek: false } });
  await box.sync();
  await until(() => box.peek === 'broken' && Object.keys(box.snippets).length === 2);
  await box.chain;
  const unread = Object.values(mock.state.folders[FOLDER.inbox]).filter((m) => !m.flags.includes('\\seen'));
  assert.equal(unread.length, 4);
});

test('apagar move para o Lixo do webmail', async (t) => {
  const { box, mock } = await setup(t);
  await box.sync();
  assert.deepEqual(await box.remove(FOLDER.inbox, ['101', '102']), { ok: true, undo: true });
  assert.deepEqual(inboxIds(mock), ['103', '104', '105']);
  assert.equal(Object.keys(mock.state.folders[FOLDER.trash]).length, 2);
  assert.deepEqual(box.lists[FOLDER.inbox].messages.map((m) => m.id), ['105', '104', '103']);
});

test('spam e não é spam', async (t) => {
  const { box, mock } = await setup(t);
  await box.sync();
  assert.deepEqual(await box.reportSpam(FOLDER.inbox, ['103'], true), { ok: true, undo: true });
  assert.equal(mock.state.calls.find((c) => c.action === 'reportSpam').spam, '1');
  const [id] = Object.keys(mock.state.folders[FOLDER.spam]);
  await box.openFolder(FOLDER.spam);
  assert.deepEqual(await box.reportSpam(FOLDER.spam, [id], false), { ok: true, undo: true });
  assert.equal(inboxIds(mock).length, 5);
});

test('se o webmail recusar, a mensagem volta à lista', async (t) => {
  const { box, mock } = await setup(t);
  await box.sync();
  mock.state.failNext = 'deleteMessages';
  const res = await box.remove(FOLDER.inbox, ['104']);
  assert.deepEqual(res, { ok: false, error: 'Operação indisponível.' });
  assert.ok(box.lists[FOLDER.inbox].messages.some((m) => m.id === '104'));
  assert.ok(inboxIds(mock).includes('104'));
});

test('sem rede, apagar falha e a mensagem volta à lista', async (t) => {
  const { box, mock } = await setup(t);
  await box.sync();
  mock.state.down = true;
  const res = await box.remove(FOLDER.inbox, ['104']);
  assert.equal(res.ok, false);
  assert.equal(box.status, 'offline');
  assert.ok(box.lists[FOLDER.inbox].messages.some((m) => m.id === '104'));
});

test('nunca apaga com base numa lista antiga em que o id mudou de mensagem', async (t) => {
  const first = await setup(t);
  await first.box.sync();
  const cache = JSON.parse(JSON.stringify(first.box.toCache()));
  const { box, mock } = await setup(t, { cache });
  mock.state.folders[FOLDER.inbox][104].subject = 'Outra mensagem';
  const res = await box.remove(FOLDER.inbox, ['104']);
  assert.equal(res.ok, false);
  assert.ok(inboxIds(mock).includes('104'));
  assert.ok(!mock.state.calls.some((c) => c.action === 'deleteMessages'));
});

test('sem sessão pede login; sessão expirada a meio é detetada', async (t) => {
  const { box, mock, setCookie } = await setup(t, { signedIn: false });
  let asked = 0;
  box.on('auth', () => { asked++; });
  await box.sync();
  assert.equal(box.status, 'login');
  setCookie(mock.newSession());
  await box.sync();
  assert.equal(box.status, 'ok');
  mock.state.sessions.clear();
  const res = await box.remove(FOLDER.inbox, ['104']);
  assert.equal(res.ok, false);
  assert.equal(box.status, 'login');
  assert.equal(asked, 2);
  assert.ok(box.lists[FOLDER.inbox].messages.some((m) => m.id === '104'));
});

test('avisa só de mensagens novas', async (t) => {
  const { box, mock } = await setup(t);
  const fresh = [];
  box.on('new-mail', (m) => fresh.push(...m.map((x) => x.id)));
  await box.sync();
  assert.deepEqual(fresh, []);
  mock.state.folders[FOLDER.inbox][106] = { ...mock.state.folders[FOLDER.inbox][105], subject: 'Nova', flags: ['unseen'] };
  await box.sync();
  await box.sync();
  assert.deepEqual(fresh, ['106']);
});

test('o registo de diagnóstico não inclui conteúdo nem o token', async (t) => {
  const { box, log } = await setup(t);
  await box.sync();
  await box.body(FOLDER.inbox, '101');
  const all = log.join('\n');
  assert.ok(log.length > 3);
  assert.doesNotMatch(all, /cozinha|Marta|tok-123|exemplo\.pt/);
});

// ---------- Ordenação ----------

/** Junta mensagens antigas à Caixa de Entrada: ids 1..n, todas lidas. */
function addOld(mock, n, fields = () => ({})) {
  for (let i = 1; i <= n; i++) {
    mock.state.folders[FOLDER.inbox][i] = { subject: `Antiga ${i}`, from: ['Arquivo', 'arquivo@exemplo.pt'], date: '01/02/2020', flags: ['\\seen'], msgtext: `Texto ${i}`, ...fields(i) };
  }
}
const ids = (box) => box.lists[FOLDER.inbox].messages.map((m) => m.id);

test('mais antigas primeiro mostra as mais antigas da pasta inteira', async (t) => {
  const { box, mock } = await setup(t);
  addOld(mock, 95);
  await box.sync();
  assert.deepEqual(ids(box).slice(0, 6), ['105', '104', '103', '102', '101', '95']);
  assert.deepEqual(await box.setOrder(FOLDER.inbox, 'asc'), { ok: true });
  assert.equal(box.lists[FOLDER.inbox].messages.length, 50);
  assert.deepEqual(ids(box).slice(0, 3), ['1', '2', '3']);
  await box.openFolder(FOLDER.inbox, { more: true });
  assert.deepEqual([ids(box)[0], ids(box).at(-1), ids(box).length], ['1', '105', 100]);
  await box.setOrder(FOLDER.inbox, 'desc');
  assert.equal(ids(box)[0], '105');
  assert.deepEqual(mock.state.sort, {}, 'a ordem escolhida no webmail não muda');
});

test('respeita a ordem que o webmail tiver, seja qual for', async (t) => {
  const { box, mock } = await setup(t);
  addOld(mock, 60);
  mock.state.sort[FOLDER.inbox] = { sortby: 1, sortdir: 0 };
  await box.sync();
  assert.deepEqual(ids(box).slice(0, 2), ['105', '104']);
  await box.setOrder(FOLDER.inbox, 'asc');
  assert.deepEqual(ids(box).slice(0, 2), ['1', '2']);
  mock.state.sort[FOLDER.inbox] = { sortby: 7, sortdir: 0 };
  await box.setOrder(FOLDER.inbox, 'desc');
  assert.deepEqual(ids(box).slice(0, 2), ['105', '104']);
});

test('ordena mesmo que o servidor ignore o início do intervalo pedido', async (t) => {
  const { box, mock } = await setup(t);
  addOld(mock, 95);
  mock.state.ignoreSliceStart = true;
  await box.sync();
  await box.setOrder(FOLDER.inbox, 'asc');
  assert.deepEqual([ids(box)[0], ids(box).length], ['1', 50]);
});

test('com as mais antigas primeiro continua a avisar de mensagens novas', async (t) => {
  const { box, mock } = await setup(t);
  addOld(mock, 95);
  const fresh = [];
  box.on('new-mail', (m) => fresh.push(...m.map((x) => x.id)));
  await box.sync();
  await box.setOrder(FOLDER.inbox, 'asc');
  mock.state.folders[FOLDER.inbox][106] = { ...mock.state.folders[FOLDER.inbox][105], subject: 'Nova', flags: ['unseen'] };
  await box.sync();
  assert.deepEqual(fresh, ['106']);
});

test('pasta vazia e pasta pequena em ordem ascendente', async (t) => {
  const { box } = await setup(t);
  await box.sync();
  await box.setOrder(FOLDER.trash, 'asc');
  assert.deepEqual(box.lists[FOLDER.trash].messages, []);
  await box.setOrder(FOLDER.inbox, 'asc');
  assert.deepEqual(ids(box), ['101', '102', '103', '104', '105']);
});

// ---------- Pesquisa ----------

const found = (box) => box.snapshot().search.messages;

test('procura texto no corpo das mensagens de toda a pasta', async (t) => {
  const { box, mock } = await setup(t);
  addOld(mock, 95, (i) => (i === 7 ? { msgtext: 'contém a palavra AGULHA aqui' } : {}));
  await box.sync();
  await box.find(FOLDER.inbox, 'all', ' agulha ');
  assert.deepEqual(found(box).map((m) => m.subject), ['Antiga 7']);
  await box.find(FOLDER.inbox, 'all', 'bancada em pedra');
  assert.deepEqual(found(box).map((m) => m.id), ['101'], 'se já está na lista, usa o id verdadeiro');
  await box.find(FOLDER.inbox, 'all', '');
  assert.equal(box.snapshot().search, null);
});

test('procura por email encontra remetentes e destinatários, sem repetidos', async (t) => {
  const { box, mock } = await setup(t);
  mock.state.folders[FOLDER.inbox][101].cc = ['Contas', 'contas@exemplo.pt'];
  mock.state.folders[FOLDER.inbox][105].from = ['Contas', 'contas@exemplo.pt'];
  mock.state.folders[FOLDER.inbox][105].cc = ['Contas', 'contas@exemplo.pt'];
  mock.state.folders[FOLDER.inbox][105].date = '29/12/2026';
  await box.sync();
  await box.find(FOLDER.inbox, 'people', 'contas@exemplo.pt');
  assert.deepEqual(found(box).map((m) => m.id), ['105', '104', '101']);
  assert.equal(box.search.warning, undefined);
});

test('se a procura por remetente falhar, mostra o resto e avisa', async (t) => {
  const { box, mock } = await setup(t);
  await box.sync();
  mock.state.failNext = 'search';
  await box.find(FOLDER.inbox, 'people', 'contas@exemplo.pt');
  assert.deepEqual(found(box).map((m) => m.id), ['104']);
  assert.match(box.search.warning, /remetente/);
});

test('apagar um resultado apaga a mensagem certa, mesmo com os ids trocados', async (t) => {
  const { box, mock } = await setup(t);
  addOld(mock, 95, (i) => (i % 10 === 0 ? { subject: `Recibo ${i}`, date: `${10 + i / 10}/02/2020` } : {}));
  await box.sync();
  await box.find(FOLDER.inbox, 'all', 'recibo');
  // Dos 9 recibos, só os ids 1..45 estão fora da lista carregada.
  const target = found(box).find((m) => m.subject === 'Recibo 20');
  assert.match(target.id, /^v/);
  // Chega entretanto outra mensagem que também coincide: todos os ids temporários avançam um.
  mock.state.folders[FOLDER.inbox][106] = { ...mock.state.folders[FOLDER.inbox][105], subject: 'Recibo novo' };
  mock.renumber();
  assert.deepEqual(await box.remove(FOLDER.inbox, [target.id]), { ok: true, undo: true });
  assert.deepEqual(Object.values(mock.state.folders[FOLDER.trash]).map((m) => m.subject), ['Recibo 20']);
  assert.ok(!found(box).some((m) => m.subject === 'Recibo 20'));
  // Seleção mista: um resultado da lista carregada e um só da pesquisa.
  const mixed = found(box).filter((m) => ['Recibo 90', 'Recibo 10'].includes(m.subject)).map((m) => m.id);
  assert.deepEqual(await box.reportSpam(FOLDER.inbox, mixed, true), { ok: true, undo: true });
  assert.deepEqual(Object.values(mock.state.folders[FOLDER.spam]).map((m) => m.subject).sort(), ['Recibo 10', 'Recibo 90']);
});

test('não age sobre resultados que já não existem ou que são indistinguíveis', async (t) => {
  const { box, mock } = await setup(t);
  addOld(mock, 95, (i) => (i <= 3 ? { subject: 'Igual' } : {}));
  await box.sync();
  await box.find(FOLDER.inbox, 'all', 'igual');
  const [first] = found(box);
  let res = await box.remove(FOLDER.inbox, [first.id]);
  assert.equal(res.ok, false);
  assert.match(res.error, /várias mensagens iguais/);
  assert.equal(found(box).length, 3);
  await box.find(FOLDER.inbox, 'all', 'Antiga 9');
  const gone = found(box).find((m) => m.subject === 'Antiga 9');
  delete mock.state.folders[FOLDER.inbox][9];
  res = await box.remove(FOLDER.inbox, [gone.id]);
  assert.match(res.error, /já não está/);
  assert.deepEqual(Object.keys(mock.state.folders[FOLDER.trash]), []);
});

test('abrir um resultado traz a mensagem certa e marca-a como lida', async (t) => {
  const { box, mock } = await setup(t);
  addOld(mock, 95, (i) => (i === 12 ? { flags: ['unseen'] } : {}));
  await box.sync();
  await box.find(FOLDER.inbox, 'all', 'texto 1');
  const target = found(box).find((m) => m.subject === 'Antiga 12');
  mock.state.folders[FOLDER.inbox][13].msgtext = 'outra coisa';
  box.webmailWindow(1); // o webmail aberto pode ter mexido nos ids
  const { body } = await box.body(FOLDER.inbox, target.id);
  assert.equal(body.html, 'Texto 12');
  assert.deepEqual(await box.setRead(FOLDER.inbox, [target.id], true), { ok: true });
  assert.ok(mock.state.folders[FOLDER.inbox][12].flags.includes('\\seen'));
  assert.equal(found(box).find((m) => m.id === target.id).unread, false);
});

test('datas do webmail', () => {
  assert.equal(timestamp({ dateRaw: 1700000000, date: '' }), 1700000000000);
  assert.equal(timestamp({ dateRaw: '2026-12-29T10:00:00Z', date: '' }), Date.UTC(2026, 11, 29, 10));
  assert.equal(timestamp({ dateRaw: null, date: '28/12/2026' }), new Date(2026, 11, 28).getTime());
  assert.ok(Number.isNaN(timestamp({ dateRaw: null, date: 'ontem' })));
});

// ---------- Anexos ----------

test('descarrega um anexo com o endereço pedido de novo', async (t) => {
  const { box, client } = await setup(t);
  await box.sync();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anexos-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const old = (await box.body(FOLDER.inbox, '101')).body.attachments[0];
  const { url, name } = (await box.body(FOLDER.inbox, '101', { fresh: true })).body.attachments[0];
  await assert.rejects(client.attachment(old.url, old.name), /página em vez do anexo/);
  const target = path.join(dir, name);
  await saveResponse(await client.attachment(url, name), target);
  assert.equal(fs.readFileSync(target, 'utf8'), 'conteúdo de Orçamento cozinha.pdf');
  assert.deepEqual(fs.readdirSync(dir), [name]);
  assert.equal(path.basename(freeName(dir, name)), 'Orçamento cozinha (2).pdf');
  await assert.rejects(client.attachment('https://outro.example/x', 'x'), /fora do webmail/);
});

test('nomes de anexos não podem sair da pasta escolhida', () => {
  assert.equal(safeName('../../etc/passwd'), '-..-etc-passwd');
  assert.equal(safeName('.bashrc'), 'bashrc');
  assert.equal(safeName('fatura\u202efdp.exe'), 'faturafdp.exe');
  assert.equal(safeName('  '), 'anexo');
  assert.ok(safeName(`${'a'.repeat(300)}.pdf`).endsWith('.pdf'));
});

test('mensagens guardadas pela versão 1.0 voltam a ser lidas para saber os anexos', async (t) => {
  const { box } = await setup(t);
  await box.sync();
  box.bodies.set(`${FOLDER.inbox}/101`, { html: 'antigo', parts: [], attachments: 2 });
  assert.equal((await box.body(FOLDER.inbox, '101')).body.attachments.length, 2);
  box.bodies.set(`${FOLDER.inbox}/102`, { html: 'antigo', parts: [], attachments: 0 });
  assert.deepEqual((await box.body(FOLDER.inbox, '102')).body.attachments, []);
});

// ---------- Enviar ----------

const FROM = { index: 0, email: 'utilizador@sapo.pt' };
const compose = (fields = {}, files = []) => {
  const { message, error } = buildMessage({ to: 'marta@exemplo.pt', subject: 'Olá', text: 'Bom dia', from: FROM, ...fields }, { files });
  assert.equal(error, undefined);
  return message;
};
const attachment = (name, data, type = 'application/pdf') => ({ name, type, size: data.length, data: Buffer.from(data) });
const sends = (mock) => mock.state.calls.filter((c) => c.action === 'sendMessage').length;

test('destinatários: nomes, vírgulas, pontos e vírgulas, espaços, repetidos e erros', () => {
  const ok = (text, emails) => assert.deepEqual(parseRecipients(text), { emails, invalid: [] });
  ok('Marta Nogueira <marta@exemplo.pt>, ', ['marta@exemplo.pt']);
  ok('"Nogueira, Marta" <marta@exemplo.pt>; rui@exemplo.pt', ['marta@exemplo.pt', 'rui@exemplo.pt']);
  ok('a@x.pt b@y.co.uk\nA@X.pt', ['A@X.pt', 'b@y.co.uk']);
  ok('', []);
  for (const bad of ['marta', 'marta@exemplo', 'Marta <marta@>', 'joão@exemplo.pt', 'marta@exemplo.pt Marta']) {
    assert.equal(parseRecipients(bad).invalid.length, 1, bad);
  }
  assert.match(buildMessage({ to: 'marta@exemplo' }).error, /"marta@exemplo" não é válido/);
  assert.match(buildMessage({ to: ' , ' }).error, /pelo menos um destinatário/);
  assert.equal(buildMessage({ bcc: 'a@x.pt' }).error, undefined);
  assert.equal(buildMessage({ text: 'só texto' }, { draft: true }).error, undefined);
  assert.match(buildMessage({ to: 'a@x.pt' }, { files: [{ size: 20_000_001 }] }).error, /20 MB/);
});

test('o texto escrito chega tal e qual, sem ser lido como HTML', () => {
  assert.equal(toHtml('1 < 2 & "x"\r\n\n  dois'), '<div>1 &lt; 2 &amp; &quot;x&quot;</div><div><br></div><div>&nbsp; dois</div>');
  assert.match(toHtml('a', '<b>Eu</b>'), /<div>a<\/div><div><br><\/div><div id="sig-001"><b>Eu<\/b><\/div>$/);
});

test('envia com destinatários, assinatura e anexos, e aparece nos Enviados', async (t) => {
  const { box, mock } = await setup(t);
  await box.sync();
  await box.openFolder(FOLDER.sent);
  const steps = [];
  const files = [attachment('Orçamento.pdf', '%PDF-1'), attachment('foto.png', Buffer.from([0, 255, 13, 10, 45, 45]), 'image/png')];
  const signature = box.account.identities[0].signature;
  const res = await box.send(compose({ cc: 'rui@exemplo.pt', bcc: 'eu@exemplo.pt', signature }, files), (n, total) => steps.push(`${n}/${total}`));
  assert.deepEqual(res, { ok: true, warning: undefined });
  const [m] = mock.state.sent;
  assert.deepEqual([m.to, m.cc, m.bcc, m.subject, m.identity, m.hmac], [['marta@exemplo.pt'], ['rui@exemplo.pt'], ['eu@exemplo.pt'], 'Olá', '0', 'hmac1']);
  assert.match(m.html, /^<div>Bom dia<\/div>.*Utilizador Teste/);
  assert.deepEqual(m.files.map((f) => [f.name, f.type]), [['Orçamento.pdf', 'application/pdf'], ['foto.png', 'image/png']]);
  assert.deepEqual(m.files.map((f) => f.data), files.map((f) => f.data));
  assert.deepEqual(steps, ['1/2', '2/2', '0/0']);
  assert.equal(box.lists[FOLDER.sent].messages[0].subject, 'Olá');
});

test('se o webmail recusar, diz porquê e não repete', async (t) => {
  const { box, mock } = await setup(t);
  mock.state.sendMode = 'refuse';
  const res = await box.send(compose());
  assert.deepEqual([res.ok, res.error, res.doubt], [false, 'Limite de envio atingido.', undefined]);
  assert.equal(sends(mock), 1);
});

test('nunca envia sem um anexo que falhou', async (t) => {
  const { box, mock } = await setup(t);
  mock.state.failNext = 'addAttachment';
  const res = await box.send(compose({}, [attachment('a.pdf', 'x')]));
  assert.deepEqual([res.ok, res.error], [false, 'Ficheiro recusado.']);
  assert.equal(sends(mock), 0);
});

test('resposta perdida: confirma nos Enviados e nunca envia duas vezes', async (t) => {
  const { box, mock } = await setup(t);
  mock.state.sendMode = 'lost';
  assert.equal((await box.send(compose())).ok, true);
  assert.deepEqual([sends(mock), mock.state.sent.length], [1, 1]);
});

test('resposta perdida e sem rasto nos Enviados: fica em dúvida até se confirmar', async (t) => {
  const { box, mock } = await setup(t);
  mock.state.sendMode = 'lost-unsent';
  // Uma mensagem antiga com o mesmo assunto não conta como confirmação.
  mock.state.folders[FOLDER.sent][90] = { subject: 'Olá', from: ['Marta', 'marta@exemplo.pt'], date: '01/12/2026', flags: ['\\seen'], msgtext: '' };
  const res = await box.send(compose());
  assert.deepEqual([res.ok, Boolean(res.doubt), sends(mock)], [false, true, 1]);
  assert.deepEqual(await box.wasSent(res.doubt), { ok: true, sent: false });
  mock.state.folders[FOLDER.sent][999] = { subject: 'Olá', from: ['Marta', 'marta@exemplo.pt'], date: '29/12/2026', flags: ['\\seen'], msgtext: '' };
  assert.deepEqual(await box.wasSent(res.doubt), { ok: true, sent: true });
  mock.state.down = true;
  assert.equal((await box.wasSent(res.doubt)).ok, false, 'sem rede não afirma que não foi enviada');
});

test('aviso do webmail num envio aceite chega ao utilizador', async (t) => {
  const { box, mock } = await setup(t);
  mock.state.sendMode = 'warn';
  assert.deepEqual(await box.send(compose()), { ok: true, warning: 'Não foi guardada cópia.' });
});

test('sem sessão ou com outra conta, não envia', async (t) => {
  const { box, mock } = await setup(t);
  await box.sync();
  mock.state.identities = [{ fullname: 'Outra', from_addr: 'outra@sapo.pt', default: true }];
  const other = await box.send(compose());
  assert.match(other.error, /utilizador@sapo\.pt já não está disponível/);
  mock.state.sessions.clear();
  const res = await box.send(compose());
  assert.deepEqual([res.ok, res.code, box.status], [false, 'auth', 'login']);
  assert.equal(sends(mock), 0);
});

test('usa a posição atual da identidade, mesmo que tenha mudado no webmail', async (t) => {
  const { box, mock } = await setup(t);
  mock.state.identities = [{ fullname: 'Nova', from_addr: 'nova@sapo.pt', default: true }, ...mock.state.identities];
  await box.send(compose());
  assert.equal(mock.state.sent[0].identity, '1');
});

test('guarda rascunhos no webmail', async (t) => {
  const { box, mock } = await setup(t);
  assert.deepEqual(await box.saveDraft(compose({}, [attachment('a.txt', 'olá', 'text/plain')])), { ok: true });
  assert.deepEqual([mock.state.drafts[0].files[0].name, mock.state.sent.length], ['a.txt', 0]);
});

test('sugere endereços do correio, sem os do Spam nem o próprio', async (t) => {
  const { box, mock } = await setup(t);
  mock.state.folders[FOLDER.spam][1] = { subject: 'x', from: ['Burla', 'burla@exemplo.pt'], date: '', flags: [], msgtext: '' };
  mock.state.folders[FOLDER.inbox][106] = { ...mock.state.folders[FOLDER.inbox][105], from: ['Eu', 'utilizador@sapo.pt'] };
  await box.sync();
  await box.openFolder(FOLDER.spam);
  const emails = box.contacts().map((c) => c.email);
  assert.ok(emails.includes('marta@exemplo.pt'));
  assert.ok(!emails.includes('burla@exemplo.pt') && !emails.includes('utilizador@sapo.pt'));
});

test('ficheiros a anexar: tipo, nome com acentos e pastas', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anexar-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = path.join(dir, 'Orc\u0327amento.PDF');
  fs.writeFileSync(file, 'abc');
  assert.deepEqual(describeFile(file), { path: file, name: 'Orçamento.PDF', size: 3, type: 'application/pdf' });
  assert.match(describeFile(dir).error, /é uma pasta/);
  assert.match(describeFile(path.join(dir, 'nada')).error, /já não está/);
});

test('mantém a sessão viva entre sincronizações espaçadas', async (t) => {
  const { box, mock } = await setup(t);
  await box.sync();
  mock.state.sessions.clear();
  await box.keepAlive();
  assert.equal(box.status, 'ok', 'acabou de sincronizar: não é preciso');
  box.lastSync -= 5 * 60 * 1000;
  await box.keepAlive();
  assert.equal(box.status, 'login');
});

test('o registo de um envio não inclui endereços, texto nem anexos', async (t) => {
  const { box, log } = await setup(t);
  await box.send(compose({ text: 'segredo' }, [attachment('privado.pdf', 'x')]));
  assert.match(log.join('\n'), /sendMessage/);
  assert.doesNotMatch(log.join('\n'), /segredo|privado|marta|exemplo\.pt|tok-123/);
});

test('conhece a conta e a assinatura mesmo quando a ligação foi feita pela janela de login', async (t) => {
  const { box, client } = await setup(t);
  await client.connect();
  await box.sync();
  assert.equal(box.account.email, 'utilizador@sapo.pt');
  assert.match(box.account.identities[0].signature, /Utilizador Teste/);
});

// ---------- Responder e reencaminhar ----------

const answer = async (box, id, type, fields = {}, extra = {}, files = []) => {
  const { ok, error, source } = await box.openSource(FOLDER.inbox, id, type);
  assert.ok(ok, error);
  return { source, message: { ...compose({ to: 'marta@exemplo.pt', subject: source.subject, ...fields }, files), source, ...extra } };
};
const last = (mock) => mock.state.sent.at(-1);

test('responder: destinatário, assunto, citação e ligação à conversa', async (t) => {
  const { box, mock } = await setup(t);
  await box.sync();
  const { source, message } = await answer(box, '101', 'reply', { text: 'Combinado' });
  assert.deepEqual([source.to, source.cc, source.subject, source.attachments], [[{ name: 'Marta Nogueira', email: 'marta@exemplo.pt' }], [], 'Re: Orçamento da cozinha', []]);
  assert.deepEqual(await box.send(message), { ok: true, warning: undefined });
  assert.match(last(mock).html, /^<div>Combinado<\/div>.*Citando Marta Nogueira.*bancada em pedra/s);
  assert.equal(last(mock).inReplyTo[0], mock.state.folders[FOLDER.inbox][101]);
  assert.equal(box.lists[FOLDER.inbox].messages.find((m) => m.id === '101').answered, true);
  await box.send({ ...message, quoted: false });
  assert.doesNotMatch(last(mock).html, /Citando/);
});

test('responder a todos inclui Cc; nos Enviados responde a quem recebeu', async (t) => {
  const { box, mock } = await setup(t);
  await box.sync();
  const all = await box.openSource(FOLDER.inbox, '104', 'reply_all');
  assert.deepEqual(all.source.cc, [{ name: '', email: 'contas@exemplo.pt' }]);
  mock.state.folders[FOLDER.sent][50] = { subject: 'Antiga', from: ['Eu', 'utilizador@sapo.pt'], date: '', flags: [], msgtext: 'x' };
  const sent = await box.openSource(FOLDER.sent, '50', 'reply');
  assert.equal(sent.source.to[0].email, 'destino@exemplo.pt');
});

test('reencaminhar leva os anexos do original, mais os novos e menos os retirados', async (t) => {
  const { box, mock } = await setup(t);
  await box.sync();
  const { source, message } = await answer(box, '101', 'forward', {}, { removed: [1] }, [attachment('novo.txt', 'n', 'text/plain')]);
  assert.deepEqual([source.to, source.subject], [[], 'Fwd: Orçamento da cozinha']);
  assert.deepEqual(source.attachments.map((a) => a.name), ['Orçamento cozinha.pdf', 'planta.png']);
  assert.ok((await box.send(message)).ok);
  assert.deepEqual(last(mock).files.map((f) => f.name), ['Orçamento cozinha.pdf', 'novo.txt']);
  assert.match(last(mock).html, /Mensagem reencaminhada de Marta/);
});

test('se o webmail não juntar os anexos ao reencaminhar, a app junta-os', async (t) => {
  const { box, mock } = await setup(t);
  mock.state.forwardMode = 'plain';
  await box.sync();
  const { source, message } = await answer(box, '101', 'forward', {}, { removed: [0] });
  assert.deepEqual(source.attachments.map((a) => a.name), ['Orçamento cozinha.pdf', 'planta.png']);
  assert.ok((await box.send(message)).ok);
  assert.deepEqual(last(mock).files.map((f) => [f.name, f.type, f.data.toString()]), [['planta.png', 'image/png', 'conteúdo de planta.png']]);
});

test('reencaminhar noutra sessão não perde os anexos', async (t) => {
  const { box, mock, setCookie } = await setup(t);
  await box.sync();
  const { message } = await answer(box, '101', 'forward');
  mock.state.sessions.clear();
  mock.state.sessions.add('nova');
  setCookie('websess=nova');
  assert.ok((await box.send(message)).ok);
  assert.equal(last(mock).files.length, 2);
});

test('original apagado entretanto: a resposta segue; o reencaminhamento com anexos não', async (t) => {
  const { box, mock } = await setup(t);
  await box.sync();
  const reply = await answer(box, '101', 'reply');
  const forward = await answer(box, '101', 'forward');
  delete mock.state.folders[FOLDER.inbox][101];
  assert.ok((await box.send(reply.message)).ok);
  assert.match(last(mock).html, /Citando Marta/);
  const res = await box.send(forward.message);
  assert.deepEqual([res.ok, sends(mock)], [false, 1]);
  assert.match(res.error, /anexos da mensagem original não estão disponíveis/);
  assert.ok((await box.send({ ...forward.message, removed: [0, 1] })).ok);
  assert.deepEqual(last(mock).files, []);
});

test('responder a um resultado de pesquisa responde à mensagem certa', async (t) => {
  const { box, mock } = await setup(t);
  addOld(mock, 95, (i) => (i % 10 === 0 ? { subject: 'Recibo mensal', from: [`Loja ${i}`, `loja${i}@exemplo.pt`] } : {}));
  await box.sync();
  await box.find(FOLDER.inbox, 'all', 'recibo');
  const target = found(box).find((m) => m.from.email === 'loja20@exemplo.pt');
  const { source } = await box.openSource(FOLDER.inbox, target.id, 'reply');
  assert.equal(source.to[0].email, 'loja20@exemplo.pt');
  // Outra pesquisa e uma mensagem nova trocam os ids temporários antes do envio.
  await box.find(FOLDER.inbox, 'all', 'mensal');
  mock.state.folders[FOLDER.inbox][106] = { ...mock.state.folders[FOLDER.inbox][105], subject: 'Recibo mensal' };
  mock.renumber();
  assert.ok((await box.send({ ...compose({ to: 'loja20@exemplo.pt', subject: source.subject }), source })).ok);
  assert.equal(last(mock).inReplyTo[0].from[1], 'loja20@exemplo.pt');
});

// ---------- Entrar com os dados guardados ----------

/** Página de login de faz de conta: responde à inspeção e regista o que lhe foi escrito. */
const loginPage = (page) => {
  const typed = [];
  return {
    typed, page,
    executeJavaScriptInIsolatedWorld: async (_world, [{ code }]) => {
      const fill = JSON.parse(code.slice(code.lastIndexOf('"https://login.sapo.pt", ') + 25, -1));
      await new Promise((r) => setTimeout(r, 1));
      if (!fill) return { user: false, password: false, extra: false, used: false, ...page };
      typed.push(fill);
      page.used = true;
      return true;
    },
  };
};
const autoLogin = () => {
  const credentials = { user: 'eu@sapo.pt', version: 1, read: async () => ({ user: 'eu@sapo.pt', password: 'p' }) };
  const blocks = [];
  const auto = new AutoLogin({ credentials, origin: 'https://login.sapo.pt', blocked: () => blocks.length > 0, block: (w) => blocks.push(w), log: () => {} });
  return { auto, credentials, blocks };
};

test('login automático: cada campo vai uma vez, a palavra-passe só quando é pedida', async () => {
  const { auto, blocks } = autoLogin();
  const first = loginPage({ user: true });
  // Dois avisos seguidos de que a página carregou não contam como recusa.
  assert.deepEqual(await Promise.all([auto.step(first), auto.step(first)]), [true, true]);
  assert.deepEqual(first.typed, [{ user: 'eu@sapo.pt' }]);
  const second = loginPage({ password: true });
  await auto.step(second);
  assert.equal(second.typed[0].password, 'p');
  assert.deepEqual(blocks, []);
  const again = loginPage({ password: true });
  assert.equal(await auto.step(again), false);
  assert.deepEqual([again.typed, blocks], [[], ['rejected']]);
});

test('login automático: código pedido para tudo; dados trocados a meio não ficam bloqueados', async () => {
  const code = autoLogin();
  const page = loginPage({ password: true, extra: true });
  await code.auto.step(page);
  assert.deepEqual([page.typed, code.blocks], [[], ['extra']]);
  const { auto, credentials, blocks } = autoLogin();
  await auto.step(loginPage({ password: true }));
  credentials.version += 1;
  const refused = loginPage({ password: true });
  await auto.step(refused);
  assert.deepEqual([refused.typed, blocks], [[], []]);
});

test('os dados de acesso só são escritos na página de login do SAPO', async () => {
  const run = async (origin, framed = false) => {
    const { auto } = autoLogin();
    const events = [];
    const field = { offsetParent: {}, focus() {}, dispatchEvent() {}, form: { querySelector: () => ({ click: () => events.push('enviado') }) } };
    const window = { location: { origin } };
    window.top = framed ? {} : window;
    const document = { querySelectorAll: (s) => (s.includes('password') ? [field] : []) };
    const contents = { executeJavaScriptInIsolatedWorld: async (_w, [{ code }]) => new Function('window', 'document', `return ${code}`)(window, document) };
    const sent = await auto.step(contents);
    return [sent, field.value];
  };
  assert.deepEqual(await run('https://login.sapo.pt'), [true, 'p']);
  assert.deepEqual(await run('https://login.sapo.pt.exemplo.com'), [false, undefined]);
  assert.deepEqual(await run('http://login.sapo.pt'), [false, undefined]);
  assert.deepEqual(await run('https://login.sapo.pt', true), [false, undefined]);
});

// ---------- 1.4: anular, repor, ligação recuperada, imagens embutidas e textos por enviar ----------

const subjects = (m, folder) => Object.values(m.state.folders[folder]).map((x) => x.subject);

test('anular um apagar devolve a mensagem certa, mesmo havendo outra igual no Lixo', async (t) => {
  const { box, mock } = await setup(t);
  const inbox = mock.state.folders[FOLDER.inbox];
  mock.state.folders[FOLDER.trash][400] = { ...inbox[104], md: [['html', 'x', 'cópia antiga']] };
  await box.sync();
  const news = []; box.on('new-mail', (m) => news.push(...m));
  await box.remove(FOLDER.inbox, ['104', '102']);
  const res = await box.undoLast();
  assert.equal(res.ok, true);
  assert.equal(res.folder, FOLDER.inbox);
  assert.equal(res.ids.length, 2);
  assert.deepEqual(subjects(mock, FOLDER.inbox).sort(), ['', 'Fatura de dezembro', 'Ganhou um prémio!!!', 'Orçamento da cozinha', 'Reunião de condomínio & contas']);
  assert.deepEqual(Object.keys(mock.state.folders[FOLDER.trash]), ['400']);
  assert.deepEqual(news, [], 'uma mensagem reposta não é correio novo');
  assert.deepEqual(await box.undoLast(), { ok: false, empty: true });
});

test('anular spam avisa o filtro do SAPO; noutra pasta volta à pasta de origem', async (t) => {
  const { box, mock } = await setup(t);
  mock.state.folders.RmFtaWxpYQ[300] = { ...mock.state.folders[FOLDER.inbox][101], subject: 'Da família' };
  await box.sync();
  await box.reportSpam(FOLDER.inbox, ['103'], true);
  assert.equal((await box.undoLast()).ok, true);
  assert.equal(mock.state.calls.filter((c) => c.action === 'reportSpam').at(-1).spam, '0');
  assert.ok(subjects(mock, FOLDER.inbox).includes('Ganhou um prémio!!!'));
  await box.openFolder('RmFtaWxpYQ');
  await box.reportSpam('RmFtaWxpYQ', ['300'], true);
  assert.equal((await box.undoLast()).folder, 'RmFtaWxpYQ');
  assert.deepEqual(subjects(mock, 'RmFtaWxpYQ'), ['Da família']);
  assert.equal(mock.state.calls.find((c) => c.action === 'moveMessages').mboxto, 'RmFtaWxpYQ');
});

test('anular espera pela ação em curso e desfaz várias, da última para a primeira', async (t) => {
  const { box, mock } = await setup(t);
  await box.sync();
  await box.remove(FOLDER.inbox, ['101']);
  box.remove(FOLDER.inbox, ['104']);
  await box.undoLast();
  assert.deepEqual(subjects(mock, FOLDER.trash), ['Orçamento da cozinha']);
  await box.undoLast();
  assert.deepEqual(subjects(mock, FOLDER.trash), []);
});

test('repor do Lixo; depois de apagar de vez não há nada a anular', async (t) => {
  const { box, mock } = await setup(t);
  await box.sync();
  await box.remove(FOLDER.inbox, ['101', '104']);
  await box.openFolder(FOLDER.trash);
  const [first, second] = box.lists[FOLDER.trash].messages.map((m) => m.id);
  assert.deepEqual(await box.restore(FOLDER.trash, [first]), { ok: true, undo: true });
  assert.equal(inboxIds(mock).length, 4);
  assert.deepEqual(await box.remove(FOLDER.trash, [second]), { ok: true, undo: false });
  assert.deepEqual(await box.undoLast(), { ok: false, empty: true });
});

test('se anular falhar, a mensagem fica onde estava e dá para tentar outra vez', async (t) => {
  const { box, mock } = await setup(t);
  await box.sync();
  await box.remove(FOLDER.inbox, ['104']);
  mock.state.failNext = 'moveMessages';
  assert.deepEqual(await box.undoLast(), { ok: false, error: 'Operação indisponível.' });
  assert.deepEqual(subjects(mock, FOLDER.trash), ['Fatura de dezembro']);
  assert.equal((await box.undoLast()).ok, true);
  await box.remove(FOLDER.inbox, [box.lists[FOLDER.inbox].messages[0].id]);
  mock.state.folders[FOLDER.trash] = {};
  assert.match((await box.undoLast()).error, /já não está na pasta Lixo/);
});

test('apagar uma mensagem que não está na lista carregada confirma primeiro que é a mesma', async (t) => {
  const { box, mock } = await setup(t);
  await box.sync();
  await box.body(FOLDER.inbox, '104');
  box.lists[FOLDER.inbox] = { ...box.lists[FOLDER.inbox], messages: box.lists[FOLDER.inbox].messages.filter((m) => m.id !== '104') };
  const real = mock.state.folders[FOLDER.inbox][104];
  mock.state.folders[FOLDER.inbox][104] = { ...real, subject: 'Outra' };
  assert.match((await box.remove(FOLDER.inbox, ['104'])).error, /A pasta mudou/);
  mock.state.folders[FOLDER.inbox][104] = real;
  box.lists[FOLDER.inbox].messages = box.lists[FOLDER.inbox].messages.filter((m) => m.id !== '104');
  assert.equal((await box.remove(FOLDER.inbox, ['104'])).ok, true);
  assert.deepEqual(subjects(mock, FOLDER.trash), ['Fatura de dezembro']);
  assert.match((await box.remove(FOLDER.inbox, ['999'])).error, /Abra a pasta outra vez/);
});

test('o aviso de falta de ligação desaparece no primeiro pedido que resulta', async (t) => {
  const { box, mock } = await setup(t);
  await box.sync();
  let online = 0; box.on('online', () => { online++; });
  mock.state.down = true;
  await box.setRead(FOLDER.inbox, ['104'], true);
  assert.equal(box.status, 'offline');
  mock.state.down = false;
  await box.setRead(FOLDER.inbox, ['104'], true);
  assert.deepEqual([box.status, box.error, online], ['ok', null, 1]);
});

test('imagens embutidas: só do webmail, só imagens, e ficam guardadas com a mensagem', async (t) => {
  const { box, mock } = await setup(t);
  await box.sync();
  await box.body(FOLDER.inbox, '101');
  const url = (id, base = mock.base) => `${base}/v7/imp/view.php?actionID=view_attach&id=${id}&muid=x`;
  const asked = [url(2), url(9), url(2, 'https://mau.example'), `${mock.base}/v7/imp/download.php?actionID=view_attach`];
  const { ok, images } = await box.images(FOLDER.inbox, '101', asked);
  assert.equal(ok, true);
  assert.deepEqual(Object.keys(images), [url(2)]);
  assert.match(images[url(2)], /^data:image\/png;base64,iVBOR/);
  assert.deepEqual((await box.body(FOLDER.inbox, '101')).body.images, images);
});

test('pré-visualiza as mensagens à vista, para lá das primeiras 30', async (t) => {
  const { box, mock } = await setup(t);
  addOld(mock, 45);
  await box.sync();
  box.preview(FOLDER.inbox, ['3', '4']);
  await until(() => box.snippets[`${FOLDER.inbox}/3`] !== undefined && box.snippets[`${FOLDER.inbox}/4`] !== undefined);
  assert.equal(box.snippets[`${FOLDER.inbox}/6`], undefined);
});

test('erros ao escrever a mensagem dizem em que campo estão', () => {
  assert.deepEqual(buildMessage({ to: 'a@x.pt', cc: 'marta@exemplo' }), { error: 'O endereço "marta@exemplo" não é válido.', field: 'cc', value: 'marta@exemplo' });
  assert.equal(buildMessage({ to: '' }).field, 'to');
});

test('erros do sistema aparecem em português', () => {
  assert.equal(explain(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })), 'Não há espaço livre no disco.');
  assert.doesNotMatch(explain(new Error('EWHATEVER: something')), /something/);
});

test('textos por enviar: cifrados, só a última versão, e nada depois de apagar', async (t) => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'correio-')), 'por-enviar');
  t.after(() => fs.rmSync(path.dirname(dir), { recursive: true, force: true }));
  const wait = [];
  const cipher = {
    encrypt: (s) => new Promise((r) => wait.push(() => r(Buffer.from(Buffer.from(s).toString('base64'))))),
    decrypt: async (b) => Buffer.from(b.toString(), 'base64').toString(),
  };
  const unsent = new Unsent(dir, cipher);
  const first = unsent.save('a1', { text: 'primeira' });
  const second = unsent.save('a1', { text: 'segunda' });
  wait[1](); await second; wait[0](); await first;
  assert.deepEqual(await unsent.all(), [{ id: 'a1', message: { text: 'segunda' } }]);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'a1.bin'), 'utf8'), /segunda/);
  const late = unsent.save('a1', { text: 'terceira' });
  unsent.remove('a1');
  wait[2](); await late;
  assert.deepEqual(await unsent.all(), []);
  fs.writeFileSync(path.join(dir, 'mau.bin'), 'x');
  assert.deepEqual(await unsent.all(), []);
});

test('um resultado de pesquisa mantém o seu id fora da lista: a posição na pesquisa é outra mensagem', async (t) => {
  const { mock, box } = await setup(t);
  const inbox = mock.state.folders[FOLDER.inbox];
  for (let i = 1; i <= 70; i++) inbox[i] = { subject: `Antiga ${i}`, from: [`C${i}`, `c${i}@exemplo.pt`], date: '01/02/2020', flags: ['\\seen'], msgtext: `<div>Texto ${i}</div>` };
  await box.sync();
  await box.find(FOLDER.inbox, 'text', 'antiga 3');
  const item = box.search.items.at(-1);
  assert.deepEqual([item.m.subject, item.m.id], ['Antiga 3', '11']);
  const m = box.known(FOLDER.inbox, item.id);
  assert.equal(m.id, item.id);
  assert.match((await box.body(FOLDER.inbox, m.id)).body.html, /Texto 3</);
  assert.equal((await box.remove(FOLDER.inbox, [m.id])).ok, true);
  assert.deepEqual([Boolean(inbox[3]), Boolean(inbox[11])], [false, true]);
});

test('arranque automático em Linux: ficheiro .desktop com o caminho escapado', (t) => {
  const autostart = require('../src/autostart');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'correio-'));
  const before = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir;
  t.after(() => { if (before === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = before; fs.rmSync(dir, { recursive: true }); });
  assert.equal(autostart.enabled(), false);
  autostart.set(true, '/opt/Meu Correio/correio');
  assert.match(fs.readFileSync(path.join(dir, 'autostart', 'correio.desktop'), 'utf8'), /^Exec="\/opt\/Meu Correio\/correio"$/m);
  assert.equal(autostart.enabled(), true);
  autostart.set(false);
  assert.equal(autostart.enabled(), false);
  assert.equal(autostart.quote('/a$b%c'), '"/a\\\\$b%%c"');
});

test('assuntos com códigos de HTML leem-se com acentos, na lista e ao responder', async (t) => {
  const { readable } = require('../src/subject');
  assert.equal(readable('C&amp;eacute;sar enviou-lhe informa&ccedil;&otilde;es &#8220;j&#225;&#8221;'), 'César enviou-lhe informações “já”');
  assert.equal(readable('Pão & vinho, R&D, a&copy=1, &naoexiste;'), 'Pão & vinho, R&D, a&copy=1, &naoexiste;');
  assert.equal(readable(undefined), '');
  const { mock, client, box } = await setup(t);
  mock.state.folders[FOLDER.inbox][101].subject = 'C&amp;eacute;sar';
  await box.sync();
  assert.equal(box.lists[FOLDER.inbox].messages.find((m) => m.id === '101').subject, 'César');
  assert.match((await client.composeFrom(FOLDER.inbox, '101', 'reply')).subject, /César$/);
});

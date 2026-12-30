'use strict';
// Percurso completo na app verdadeira (Electron) contra o servidor de teste.
// Uso: node test/e2e.js [pasta para capturas de ecrã]   (em Linux: xvfb-run -a node test/e2e.js)
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright');
const { createMock } = require('./mock-server');
const { FOLDER } = require('../src/sapo-client');

const shots = process.argv[2];

(async () => {
  const mock = createMock();
  const base = await mock.start();
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'correio-'));
  const launch = () => _electron.launch({
    executablePath: require('electron'),
    args: [process.env.CORREIO_APP || path.join(__dirname, '..'), ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])],
    env: { ...process.env, CORREIO_BASE: base, CORREIO_LOGIN_ORIGIN: mock.sso, CORREIO_DATA: data, CORREIO_MINUTE_MS: '750', CORREIO_PREFETCH_MS: '20', HTTPS_PROXY: '', HTTP_PROXY: '', https_proxy: '', http_proxy: '' },
  });
  const step = (name) => console.log(`✓ ${name}`);
  const mainPage = async (app) => {
    for (;;) {
      const page = app.windows().find((w) => w.url().startsWith('file:'));
      if (page) return page;
      await app.waitForEvent('window');
    }
  };
  const shot = async (page, name) => { if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`) }); };
  const inbox = mock.state.folders[FOLDER.inbox];

  let app = await launch();
  let page = await mainPage(app);
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  // 1. Primeiro arranque: a janela de login do SAPO abre sozinha.
  let loginPage;
  for (let i = 0; i < 400 && !loginPage; i++) {
    loginPage = app.windows().find((w) => w.url().includes('/Login.do'));
    await page.waitForTimeout(100);
  }
  assert.ok(loginPage, 'a janela de login abriu');
  await loginPage.fill('[name=username]', 'utilizador@sapo.pt');
  await loginPage.click('button');
  await loginPage.fill('[name=pwd]', 'segredo');
  await loginPage.click('button');
  await page.waitForSelector('.msg');
  assert.equal(await page.locator('.msg').count(), 5);
  assert.ok(!app.windows().some((w) => w.url().includes('/Login.do')), 'a janela de login fechou');
  step('login na página do SAPO e lista carregada');

  // 2. Mensagem completa, sem scripts nem imagens remotas.
  await page.waitForFunction(() => document.querySelectorAll('.msg .snippet:not(:empty)').length === 5);
  await page.click('.msg[data-id="104"]');
  const body = page.frameLocator('#m-body');
  await body.getByText('Valor a pagar').waitFor();
  await page.waitForFunction(() => !document.querySelector('.msg[data-id="104"]').classList.contains('unread'));
  assert.ok(inbox[104].flags.includes('\\seen'));
  assert.match(await page.textContent('#m-attachments'), /1 anexo.*fatura:12\.pdf/s);
  assert.equal(await body.getByText('Imagens bloqueadas').count(), 0);
  await shot(page, '1-html');

  // Anexos: um com a janela de gravação, vários com escolha de pasta.
  const files = path.join(data, 'transferencias');
  fs.mkdirSync(files);
  await app.evaluate(({ dialog }, dir) => {
    dialog.showSaveDialog = async (_w, o) => { globalThis.offered = o.defaultPath; return { canceled: false, filePath: `${dir}/escolhido.pdf` }; };
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
  }, files);
  await page.click('#attachments button');
  await page.getByText('"escolhido.pdf" guardado em transferencias.').waitFor();
  assert.ok(await page.isVisible('#toast button'));
  assert.equal(path.basename(await app.evaluate(() => globalThis.offered)), '-fatura-12.pdf');
  assert.equal(fs.readFileSync(path.join(files, 'escolhido.pdf'), 'utf8'), 'conteúdo de ../fatura:12.pdf');
  await page.click('.msg[data-id="101"]');
  await body.getByText('bancada em pedra').waitFor();
  await shot(page, '4-anexos');
  await page.click('#btn-save-all');
  await page.getByText('2 anexos guardados em transferencias.').waitFor();
  await page.click('#btn-save-all');
  await page.waitForTimeout(300);
  assert.deepEqual(fs.readdirSync(files).sort(), ['Orçamento cozinha (2).pdf', 'Orçamento cozinha.pdf', 'escolhido.pdf', 'planta (2).png', 'planta.png'].sort());
  await app.evaluate(({ dialog }) => { dialog.showSaveDialog = async () => ({ canceled: true }); });
  await page.click('#attachments button');
  await page.waitForTimeout(150);
  assert.equal(await page.getAttribute('#attachments button', 'aria-busy'), null);
  step('anexos guardados no disco, sem substituir ficheiros');

  await page.click('.msg[data-id="103"]');
  await body.getByText('Parabéns').waitFor();
  assert.equal(await body.locator('img, script').count(), 0);
  assert.ok(await page.isVisible('#m-images'));
  assert.equal(await page.title(), 'Correio');
  await page.click('.msg[data-id="102"]');
  await body.getByText('A Administração').waitFor();
  await shot(page, '2-texto');
  step('mensagem completa, com scripts e imagens remotas bloqueados');

  // 3. Spam e apagar chegam ao webmail; a app passa à mensagem seguinte.
  await page.click('.msg[data-id="103"]');
  await page.click('#btn-spam');
  await page.getByText('marcada como spam no webmail').waitFor();
  assert.ok(!inbox[103]);
  assert.equal(Object.values(mock.state.folders[FOLDER.spam])[0].subject, 'Ganhou um prémio!!!');
  await page.waitForSelector('.msg[data-id="102"][aria-selected="true"]');
  await page.keyboard.press('Delete');
  await page.getByText('movida para o Lixo do webmail').waitFor();
  assert.ok(!inbox[102]);
  await page.waitForFunction(() => document.querySelectorAll('.msg').length === 3);
  step('spam e apagar executados no webmail');

  // 4. Recusa do webmail: a mensagem volta e há aviso.
  mock.state.failNext = 'deleteMessages';
  await page.click('.msg[data-id="101"]');
  await page.click('#btn-remove');
  await page.getByText('A mensagem não foi apagada. Operação indisponível.').waitFor();
  await page.waitForSelector('.msg[data-id="101"]');
  assert.ok(inbox[101]);
  step('erro do webmail repõe a mensagem');

  // 5. No Spam, apagar é definitivo: pede confirmação e respeita o "Cancelar".
  await page.getByRole('button', { name: /^Spam/ }).first().click();
  await page.waitForFunction(() => document.querySelector('#folder-name').textContent === 'Spam' && document.querySelector('.msg'));
  await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => { globalThis.asked = true; return { response: 1 }; }; });
  await page.click('.msg');
  await page.click('#btn-remove');
  await page.waitForTimeout(300);
  assert.equal(await app.evaluate(() => globalThis.asked), true);
  assert.equal(Object.keys(mock.state.folders[FOLDER.spam]).length, 1);
  assert.equal(await page.locator('.msg').count(), 1);
  assert.equal((await page.locator('#btn-spam span').textContent()), 'Não é spam');
  step('apagar de vez pede confirmação');

  // 6. Correio novo aparece sozinho.
  await page.getByRole('button', { name: /Caixa de Entrada/ }).click();
  inbox[106] = { ...inbox[105], subject: 'Chegou agora', flags: ['unseen'] };
  await page.locator('.msg', { hasText: 'Chegou agora' }).waitFor({ timeout: 10000 });
  step('mensagens novas aparecem sozinhas');

  // 7. Ordenar por data e procurar na pasta inteira.
  for (let i = 1; i <= 80; i++) {
    inbox[i] = { subject: i === 5 ? 'Contrato antigo' : `Antiga ${i}`, from: i === 5 ? ['Notário', 'notario@exemplo.pt'] : ['Arquivo', 'arquivo@exemplo.pt'], date: '01/02/2020', flags: ['\\seen'], msgtext: `<div>Texto ${i}</div>` };
  }
  await page.click('#btn-order');
  await page.waitForSelector('.msg:first-child[data-id="1"]');
  assert.match(await page.getAttribute('#btn-order', 'title'), /^Mais antigas primeiro/);
  await page.getByRole('button', { name: 'Mostrar mais recentes' }).waitFor();
  await shot(page, '5-ascendente');
  await page.click('#btn-order');
  await page.waitForSelector('.msg:first-child[data-id="106"]');
  step('ordem ascendente e descendente');

  await page.getByText('De / Para').click();
  await page.fill('#search', 'notario@exemplo.pt');
  await page.getByText('1 mensagem encontrada nesta pasta.').waitFor();
  await page.click('.msg');
  await body.getByText('Texto 5').waitFor();
  await shot(page, '6-pesquisa');
  await page.click('#btn-remove');
  await page.locator('#search-status').getByText('Nenhuma mensagem encontrada nesta pasta.').waitFor();
  assert.ok(!inbox[5]);
  await page.locator('.segments').getByText('Texto').click();
  await page.fill('#search', 'débito direto');
  await page.getByText('1 mensagem encontrada nesta pasta.').waitFor();
  assert.equal(await page.locator('.msg').getAttribute('data-id'), '104');
  await page.press('#search', 'Escape');
  await page.waitForFunction(() => document.querySelectorAll('.msg').length === 50);
  await page.click('.msg[data-id="104"]');
  await page.emulateMedia({ colorScheme: 'dark' });
  await body.getByText('Valor a pagar').waitFor();
  await shot(page, '3-escuro');
  step('procura por texto e por endereço, e apagar um resultado');

  // Escrever e enviar. As janelas de confirmação do sistema são respondidas pelo teste.
  await page.emulateMedia({ colorScheme: 'light' });
  const answer = (n) => app.evaluate(({ dialog }, r) => {
    globalThis.asked = [];
    dialog.showMessageBox = async (_w, o) => { globalThis.asked.push(o.message); return { response: r }; };
  }, n);
  const asked = () => app.evaluate(() => globalThis.asked);
  const compose = async (button = '#btn-compose') => {
    const [win] = await Promise.all([app.waitForEvent('window'), page.click(button)]);
    win.setDefaultTimeout(8000);
    win.on('pageerror', (e) => errors.push(e.message));
    await win.waitForFunction(() => !document.querySelector('#signature').hidden);
    return win;
  };
  const closed = (win) => (win.isClosed() ? null : win.waitForEvent('close'));
  const { sent, drafts } = mock.state;
  const toAttach = path.join(data, 'Relatório.pdf');
  fs.writeFileSync(toAttach, 'conteúdo do relatório');
  await app.evaluate(({ dialog }, f) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [f] }); }, toAttach);

  let win = await compose();
  await win.locator('#to').pressSequentially('nogu');
  await win.locator('#suggestions li').first().waitFor();
  await shot(win, '7-sugestoes');
  await win.press('#to', 'Enter');
  assert.equal(await win.inputValue('#to'), 'Marta Nogueira <marta@exemplo.pt>, ');
  await win.locator('#to').pressSequentially('rui@exemplo');
  await win.click('#btn-cc');
  await win.fill('#cc', 'ana@exemplo.pt');
  await win.fill('#subject', 'Orçamento aprovado');
  await win.fill('#text', 'Olá Marta,\n\nPode avançar com a cozinha.\n\nObrigado');
  await win.click('#btn-attach');
  await win.getByText('Relatório.pdf').waitFor();
  await win.click('#btn-send');
  await win.locator('#status').getByText('O endereço "rui@exemplo" não é válido.').waitFor();
  assert.equal(sent.length, 0);
  await win.fill('#to', 'Marta Nogueira <marta@exemplo.pt>, rui@exemplo.pt');
  assert.ok(await win.isHidden('#status'), 'o aviso sai ao corrigir');
  // Arrastar um ficheiro do Finder, e retirá-lo.
  const dragged = path.join(data, 'planta.png');
  fs.writeFileSync(dragged, 'png');
  await win.evaluate(() => document.body.append(Object.assign(document.createElement('input'), { type: 'file', id: 'finder' })));
  await win.setInputFiles('#finder', dragged);
  await win.evaluate(() => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(document.querySelector('#finder').files[0]);
    document.querySelector('#finder').remove();
    document.querySelector('#text').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  });
  await win.getByText('planta.png').waitFor();
  assert.equal(await win.locator('#files li').count(), 2);
  await win.getByRole('button', { name: 'Retirar planta.png' }).click();
  await win.getByText('planta.png').waitFor({ state: 'detached' });
  await shot(win, '8-escrever');
  // Com esta janela à frente, o atalho "Apagar" do menu não mexe nas mensagens.
  const before = Object.keys(inbox).length;
  await win.focus('#text');
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items.flatMap((i) => i.submenu.items).find((i) => i.label === 'Apagar').click());
  await page.waitForTimeout(400);
  assert.equal(Object.keys(inbox).length, before);
  await Promise.all([closed(win), win.press('#text', 'Control+Enter')]);
  await page.getByText('Mensagem enviada.').waitFor();
  assert.deepEqual([sent[0].to, sent[0].cc, sent[0].subject], [['marta@exemplo.pt', 'rui@exemplo.pt'], ['ana@exemplo.pt'], 'Orçamento aprovado']);
  assert.match(sent[0].html, /<div>Pode avançar com a cozinha\.<\/div>.*<b>Utilizador Teste<\/b>/);
  assert.deepEqual(sent[0].files.map((f) => [f.name, f.type, f.data.toString()]), [['Relatório.pdf', 'application/pdf', 'conteúdo do relatório']]);
  await page.getByRole('button', { name: 'Enviados' }).click();
  await page.locator('.msg').getByText('Orçamento aprovado').waitFor();
  step('escrever, sugerir endereços, anexar e enviar');

  // Falhas: o texto fica na janela e nada segue duas vezes.
  win = await compose();
  await win.fill('#to', 'rui@exemplo.pt');
  await win.fill('#subject', 'Falha');
  await win.fill('#text', 'texto que não se pode perder');
  mock.state.sendMode = 'refuse';
  await win.click('#btn-send');
  await win.locator('#status').getByText('A mensagem não foi enviada. Limite de envio atingido.').waitFor();
  // Um aviso de progresso que chegue depois da resposta não pode esconder o erro.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('compose.html')).webContents.send('compose:progress', 'A enviar…'));
  await win.waitForTimeout(200);
  assert.match(await win.textContent('#status'), /A mensagem não foi enviada/);
  assert.equal(await win.inputValue('#text'), 'texto que não se pode perder');
  mock.state.sendMode = 'lost-unsent';
  await win.click('#btn-send');
  await win.locator('#status').getByText(/Não foi possível confirmar se a mensagem seguiu/).waitFor({ timeout: 15000 });
  await shot(win, '9-duvida');
  mock.state.sendMode = null;
  await answer(1);
  await win.click('#btn-send');
  await win.waitForFunction(() => !document.querySelector('#btn-send').disabled);
  assert.match(await win.textContent('#status'), /confirmar/, 'a dúvida continua à vista');
  assert.deepEqual([await asked(), sent.length], [['Enviar outra vez?'], 1]);
  await answer(0);
  await Promise.all([closed(win), win.click('#btn-send')]);
  assert.equal(sent.length, 2);
  step('falha no envio: não perde o texto e pergunta antes de repetir');

  // Sessão terminada a meio: renova-se e envia uma só vez.
  win = await compose();
  await win.fill('#to', 'rui@exemplo.pt');
  await win.fill('#subject', 'Depois de expirar');
  mock.state.sessions.clear();
  await Promise.all([closed(win), win.click('#btn-send')]);
  assert.deepEqual(sent.slice(2).map((m) => m.subject), ['Depois de expirar']);
  step('sessão expirada ao enviar: renova-se e envia uma vez');

  // Fechar com texto por enviar.
  win = await compose();
  await win.fill('#text', 'para acabar depois');
  await answer(2);
  const closeWindow = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('compose.html')).close());
  await closeWindow();
  await page.waitForTimeout(300);
  assert.equal(await win.inputValue('#text'), 'para acabar depois');
  await app.evaluate(({ app: a }) => a.quit());
  await page.waitForTimeout(300);
  assert.deepEqual([win.isClosed(), await asked()], [false, Array(2).fill('Guardar esta mensagem como rascunho?')], 'sair também pergunta');
  await answer(0);
  await Promise.all([closed(win), closeWindow()]);
  await page.getByText('Rascunho guardado no webmail.').waitFor();
  assert.match(drafts[0].html, /para acabar depois/);
  step('fechar ou sair com texto por enviar pergunta e guarda rascunho');

  // Responder, responder a todos e reencaminhar.
  await page.getByRole('button', { name: 'Caixa de Entrada' }).click();
  await page.click('.msg[data-id="104"]');
  await body.getByText('Valor a pagar').waitFor();
  await shot(page, '11-barra');
  const ready = (w) => w.waitForFunction(() => !document.querySelector('#btn-send').disabled);
  win = await compose('#btn-reply');
  await ready(win);
  assert.deepEqual([await win.inputValue('#to'), await win.inputValue('#subject'), await win.title()], ['Águas do Concelho <faturas@exemplo.pt>, '.replace(/, $/, ''), 'Re: Fatura de dezembro', 'Re: Fatura de dezembro']);
  assert.ok(await win.evaluate(() => document.activeElement.id === 'text'));
  await win.frameLocator('#quote-preview').getByText('Citando Águas do Concelho').waitFor();
  await answer(2);
  await Promise.all([closed(win), closeWindow()]);
  assert.deepEqual(await asked(), [], 'sem nada escrito, fecha sem perguntar');
  win = await compose('#btn-reply-all');
  await ready(win);
  assert.equal(await win.inputValue('#cc'), 'contas@exemplo.pt');
  await win.keyboard.type('Já está paga, obrigado.');
  await shot(win, '12-responder');
  await Promise.all([closed(win), win.click('#btn-send')]);
  assert.deepEqual([sent.at(-1).to, sent.at(-1).cc], [['faturas@exemplo.pt'], ['contas@exemplo.pt']]);
  assert.match(sent.at(-1).html, /^<div>Já está paga, obrigado\.<\/div>.*Utilizador Teste.*Citando Águas/s);
  await page.locator('.msg[data-id="104"] svg:not([hidden]) use[href="#i-reply"]').waitFor({ state: 'attached' });
  await page.locator('.msg').getByText('Orçamento da cozinha').click();
  await body.getByText('bancada em pedra').waitFor();
  win = await compose('#btn-forward');
  await ready(win);
  assert.equal(await win.locator('#files li').count(), 2);
  assert.ok(await win.evaluate(() => document.activeElement.id === 'to'));
  await win.fill('#to', 'rui@exemplo.pt');
  await win.click('#btn-attach');
  await win.getByText('Relatório.pdf').waitFor();
  await shot(win, '13-reencaminhar');
  await win.getByRole('button', { name: 'Retirar planta.png' }).click();
  await win.getByText('planta.png').waitFor({ state: 'detached' });
  await Promise.all([closed(win), win.click('#btn-send')]);
  assert.deepEqual(sent.at(-1).files.map((f) => f.name), ['Orçamento cozinha.pdf', 'Relatório.pdf']);
  assert.match(sent.at(-1).html, /Mensagem reencaminhada de Marta/);
  step('responder, responder a todos e reencaminhar com anexos');

  // Definições: o novo intervalo vale logo.
  const syncs = async (ms) => {
    const from = mock.state.calls.length;
    await page.waitForTimeout(ms);
    return mock.state.calls.slice(from).filter((c) => c.action === 'listmailboxesApi').length;
  };
  await page.getByRole('button', { name: 'Caixa de Entrada' }).click();
  await page.click('#btn-settings');
  assert.equal(await page.inputValue('#set-minutes'), '2');
  await shot(page, '10-definicoes');
  await page.fill('#set-minutes', '500');
  await page.press('#set-minutes', 'Tab');
  await page.waitForFunction(() => document.querySelector('#set-minutes').value === '120');
  await page.waitForTimeout(500);
  assert.equal(await syncs(2000), 0);
  await page.fill('#set-minutes', '1');
  await page.press('#set-minutes', 'Tab');
  await page.waitForTimeout(100);
  const n = await syncs(2600);
  assert.ok(n >= 2 && n <= 4, `sincronizou ${n} vezes`);
  // Utilizador e palavra-passe guardados: cifrados, sem voltarem à interface.
  await page.fill('#cred-user', 'utilizador@sapo.pt');
  await page.click('#cred-save');
  await page.getByText('Falta a palavra-passe.').waitFor();
  await page.fill('#cred-pass', 'segredo');
  await page.click('#cred-save');
  await page.getByText('Guardados e cifrados').waitFor();
  assert.equal(await page.inputValue('#cred-pass'), '');
  assert.doesNotMatch(await page.evaluate(() => window.correio.settings().then(JSON.stringify)), /segredo/);
  await shot(page, '14-acesso');
  await page.click('#set-close');
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'definicoes.json'), 'utf8')).syncMinutes, 1);
  step('intervalo de verificação muda nas Definições');

  // 8. Sessão expirada: renova-se sozinha enquanto o SAPO se lembrar do utilizador.
  mock.state.sessions.clear();
  await page.waitForFunction(() => !document.querySelector('#banner').hidden);
  await page.waitForFunction(() => document.querySelector('#banner').hidden);
  assert.equal(mock.state.sessions.size, 1);
  step('sessão expirada renova-se sozinha');

  // Com os dados guardados, entra sozinha mesmo que o SAPO já não se lembre do utilizador.
  const expire = () => { mock.state.sso = false; mock.state.logins = []; mock.state.sessions.clear(); };
  const waitFor = async (fn, what) => { for (let i = 0; i < 150; i++) { if (await fn()) return; await page.waitForTimeout(100); } assert.fail(`tempo esgotado: ${what}`); };
  expire();
  await waitFor(() => mock.state.sessions.size === 1, 'login automático');
  await page.waitForFunction(() => document.querySelector('#banner').hidden);
  assert.deepEqual(mock.state.logins, ['utilizador', 'palavra-passe']);
  step('entra sozinha com os dados guardados');

  // Dados recusados: tenta uma vez e para, para não bloquear a conta.
  mock.state.password = 'outra';
  expire();
  const block = () => JSON.parse(fs.readFileSync(path.join(data, 'definicoes.json'), 'utf8')).loginBlock;
  await waitFor(() => block() === 'rejected', 'recusa');
  await page.waitForTimeout(500);
  await app.evaluate(({ powerMonitor }) => powerMonitor.emit('resume')); // acordar o Mac não pode repetir
  await page.waitForTimeout(6000);
  assert.deepEqual(mock.state.logins, ['utilizador', 'palavra-passe']);
  await page.click('#btn-settings');
  await page.getByText('O SAPO não aceitou estes dados.').waitFor();
  // Captcha: não insiste e deixa para o utilizador.
  mock.state.captcha = true;
  mock.state.logins = [];
  await page.fill('#cred-pass', 'outra');
  await page.click('#cred-save');
  await waitFor(() => block() === 'extra', 'captcha');
  assert.deepEqual(mock.state.logins, ['utilizador']);
  mock.state.captcha = false;
  await page.fill('#cred-pass', 'outra');
  await page.click('#cred-save');
  await page.click('#set-close');
  await waitFor(() => mock.state.sessions.size === 1, 'login com dados novos');
  await page.waitForFunction(() => document.querySelector('#banner').hidden);
  assert.doesNotMatch(fs.readFileSync(path.join(data, 'acesso.bin'), 'latin1'), /utilizador@|outra/);
  for (const f of ['definicoes.json', 'cache.json', 'diagnostico.log']) assert.doesNotMatch(fs.readFileSync(path.join(data, f), 'utf8'), /segredo|outra"/, f);
  step('dados recusados ou captcha: não insiste e avisa');

  // 9. Reabrir: usa a sessão guardada, sem passar outra vez pelo login.
  mock.state.sso = false;
  await app.close();
  app = await launch();
  page = await mainPage(app);
  page.setDefaultTimeout(8000);
  await page.waitForSelector('.msg');
  await page.waitForFunction(() => /atualizado/.test(document.querySelector('#folder-count').textContent));
  assert.ok(await page.isHidden('#banner'));
  step('reabrir mantém a sessão');

  // 10. Sem rede mostra o que está guardado.
  mock.state.down = true;
  await page.getByText('A mostrar o que está guardado').waitFor({ timeout: 10000 });
  assert.ok(await page.locator('.msg').count() > 0);
  step('sem rede, mostra as mensagens guardadas');

  assert.deepEqual(errors, []);
  mock.state.down = false;
  await app.close();
  mock.stop();
  fs.rmSync(data, { recursive: true, force: true });
  process.exit(0);
})().catch((e) => { console.error('✗', e); process.exit(1); });

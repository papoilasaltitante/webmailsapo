'use strict';
// Uso diário na app verdadeira: teclado, foco, anular, janelas, avisos e recuperação do que se escreve.
// Uso: node test/e2e-uso.js [pasta para capturas de ecrã]   (em Linux: xvfb-run -a node test/e2e-uso.js)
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
  mock.state.sso = true; // o SAPO ainda se lembra do utilizador: entra sem escrever nada
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'correio-'));
  const inbox = mock.state.folders[FOLDER.inbox];
  const trash = mock.state.folders[FOLDER.trash];
  const image = (id) => `${base}/v7/imp/view.php?actionID=view_attach&amp;id=${id}`;
  const person = (n) => [`Pessoa ${n}`, `pessoa${n}@exemplo.pt`];
  for (let i = 1; i <= 70; i++) {
    inbox[i] = { subject: `Antiga ${i}`, from: ['Arquivo', 'arquivo@exemplo.pt'], date: '01/02/2020', flags: ['\\seen'], msgtext: `<div>Texto ${i}</div>` };
  }
  Object.assign(inbox, {
    110: { subject: 'Fotografias', from: person(1), date: '28/12/2026', flags: ['unseen'], msgtext: '', md: [['html', 'x', `<p>Veja <a href="https://exemplo.pt/album">o álbum</a></p><img src="${image(2)}" alt="ponte"><img src="${image(9)}"><img src="cid:perdida">${'<p>linha</p>'.repeat(80)}`]] },
    111: { subject: 'Atas', from: person(2), date: '28/12/2026', flags: ['unseen', 'attach'], msgtext: '<div>Em anexo.</div>', to: [1, 2, 3, 4, 5].map(person), atc: Array.from({ length: 8 }, (_, i) => `Ata da assembleia geral de condóminos número ${i + 1} de 2026.pdf`) },
    112: { subject: 'A mais recente', from: ['', 'aviso@exemplo.pt'], date: '29/12/2026', flags: ['unseen'], msgtext: '<div>Olá.</div>' },
  });
  mock.state.folders[FOLDER.drafts][300] = { subject: 'Por acabar', from: ['Rui', 'rui@exemplo.pt'], date: '20/12/2026', flags: ['\\seen'], msgtext: '<div>rascunho</div>' };
  mock.state.folders[FOLDER.sent][301] = { subject: 'Já seguiu', from: ['Rui', 'rui@exemplo.pt'], date: '20/12/2026', flags: ['\\seen'], msgtext: '<div>enviada</div>' };

  const launch = () => _electron.launch({
    executablePath: require('electron'),
    args: [process.env.CORREIO_APP || path.join(__dirname, '..'), ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])],
    env: { ...process.env, CORREIO_BASE: base, CORREIO_LOGIN_ORIGIN: mock.sso, CORREIO_DATA: data, XDG_CONFIG_HOME: path.join(data, 'config'), CORREIO_PREFETCH_MS: '20', HTTPS_PROXY: '', HTTP_PROXY: '', https_proxy: '', http_proxy: '' },
  });
  const step = (name) => console.log(`✓ ${name}`);
  const pageAt = async (app, part) => {
    for (;;) {
      const page = app.windows().find((w) => w.url().includes(part));
      if (page) return page;
      await app.waitForEvent('window', { timeout: 10000 });
    }
  };
  const errors = [];
  const watch = (page) => { page.setDefaultTimeout(8000); page.on('pageerror', (e) => errors.push(e.message)); return page; };
  const shot = async (page, name) => { if (shots) await page.screenshot({ path: path.join(shots, `uso-${name}.png`) }); };

  let app = await launch();
  let page = watch(await pageAt(app, 'index.html'));
  await page.waitForSelector('.msg');
  const body = page.frameLocator('#m-body');
  const row = (id) => page.locator(`.msg[data-id="${id}"]`);
  const chosen = () => page.locator('.msg[aria-selected="true"]').evaluateAll((n) => n.map((x) => x.dataset.id));
  const focus = () => page.evaluate(() => document.activeElement.id || document.activeElement.textContent);
  const command = (name) => app.evaluate(({ BrowserWindow }, n) => BrowserWindow.getAllWindows().find((w) => /index\.html$/.test(w.webContents.getURL())).webContents.send('command', n), name);
  const sync = () => page.evaluate(() => window.correio.sync());
  const toast = (text) => page.locator('#toast').getByText(text).waitFor();
  /** Os menus do botão direito não se veem no teste: guarda-se o que teriam. */
  const spyMenus = () => app.evaluate(({ Menu }) => { Menu.prototype.popup = function popup() { globalThis.menu = this.items; }; });
  const menu = () => app.evaluate(() => (globalThis.menu || []).filter((i) => i.type !== 'separator').map((i) => i.label));
  await spyMenus();
  assert.equal(await focus(), 'messages');

  // Ler: passar com as setas não marca como lida; ficar um segundo marca.
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  assert.deepEqual(await chosen(), ['110']);
  assert.equal(await page.getAttribute('#messages', 'aria-activedescendant'), 'msg-110');
  await page.waitForFunction(() => !document.querySelector('[data-id="110"]').classList.contains('unread'));
  assert.deepEqual([111, 112].map((id) => inbox[id].flags.includes('\\seen')), [false, false]);
  assert.match(await row(111).getAttribute('aria-label'), /^Não lida\. Pessoa 2\. Atas\. .*Com anexos$/);
  step('as setas não marcam como lida; ficar na mensagem marca');

  // Imagens embutidas: a que o webmail dá aparece; das outras há aviso.
  assert.match(await body.locator('img[alt=ponte]').getAttribute('src'), /^data:image\/png/);
  await page.getByText('2 imagens desta mensagem não podem ser mostradas aqui.').waitFor();
  assert.ok(await page.isHidden('#m-images'));
  await body.getByText('o álbum').hover();
  await page.locator('#m-link').getByText('https://exemplo.pt/album').waitFor();
  await shot(page, '1-imagens');
  const scrolled = () => page.evaluate(() => document.querySelector('#m-body').contentWindow.scrollY);
  await page.keyboard.press('Space');
  await page.waitForFunction(() => document.querySelector('#m-body').contentWindow.scrollY > 100);
  await page.keyboard.press('Shift+Space');
  await page.waitForFunction(() => document.querySelector('#m-body').contentWindow.scrollY === 0);
  await row(110).click();
  assert.equal(await scrolled(), 0);
  step('imagens embutidas, destino das ligações e Espaço para rolar');

  // Muitos anexos e muitos destinatários.
  await row(111).click();
  await page.locator('#attachments li').nth(5).waitFor();
  assert.equal(await page.locator('#attachments li').count(), 6);
  assert.match(await page.locator('#attachments .end').first().textContent(), /2026\.pdf$/);
  await shot(page, '2-anexos');
  await page.getByRole('button', { name: 'Mostrar mais 2 anexos' }).click();
  assert.equal(await page.locator('#attachments li').count(), 8);
  assert.match(await page.textContent('#m-people'), /Pessoa 3 <pessoa3@exemplo\.pt> e mais 2$/);
  await page.getByRole('button', { name: 'e mais 2' }).click();
  assert.match(await page.textContent('#m-people'), /Pessoa 5 <pessoa5@exemplo\.pt>$/);
  step('anexos e destinatários em excesso ficam recolhidos');

  // O foco e o texto selecionado sobrevivem a uma verificação do correio.
  const spamButton = page.locator('#folders button', { hasText: 'Spam' });
  await spamButton.focus();
  inbox[113] = { ...inbox[112], subject: 'Outra que chegou' };
  await sync();
  await row(113).waitFor();
  assert.match(await focus(), /^Spam/);
  await page.keyboard.press('Backspace');
  await page.waitForTimeout(200);
  assert.ok(inbox[111], 'com o foco numa pasta, a tecla não apaga a mensagem aberta');
  await page.evaluate(() => getSelection().selectAllChildren(document.querySelector('#m-subject')));
  await sync();
  assert.equal(await page.evaluate(() => String(getSelection())), 'Atas');
  step('foco e texto selecionado mantêm-se ao verificar o correio');

  // Seleção com Shift nos dois sentidos, selecionar tudo e botão direito.
  await row(103).click();
  await page.keyboard.press('Shift+ArrowUp');
  await page.keyboard.press('Shift+ArrowUp');
  await page.keyboard.press('Shift+ArrowUp');
  assert.deepEqual(await chosen(), ['110', '105', '104', '103']);
  await page.keyboard.press('Shift+ArrowDown');
  assert.deepEqual(await chosen(), ['105', '104', '103']);
  await command('select-all');
  assert.equal((await chosen()).length, 50);
  await row(101).click({ button: 'right' });
  assert.equal((await chosen()).length, 50, 'o botão direito numa linha selecionada mantém a seleção');
  assert.deepEqual(await menu(), ['Marcar como lida', 'Marcar como spam', 'Apagar']);
  await row(112).click();
  await row(111).click({ button: 'right' });
  assert.deepEqual(await chosen(), ['111']);
  await page.waitForTimeout(100);
  await row(111).click({ button: 'right' });
  assert.deepEqual(await menu(), ['Responder', 'Responder a todos', 'Reencaminhar', 'Marcar como lida', 'Marcar como spam', 'Guardar anexos…', 'Abrir em janela própria', 'Abrir no webmail', 'Apagar']);
  await page.waitForTimeout(1200);
  assert.ok(!inbox[111].flags.includes('\\seen'), 'o botão direito não conta como leitura');
  await page.click('#m-email', { button: 'right' });
  assert.deepEqual(await menu(), ['Copiar endereço']);
  await row(110).click();
  await body.getByText('o álbum').click({ button: 'right' });
  await page.waitForTimeout(200);
  assert.deepEqual((await menu()).slice(-2), ['Abrir ligação', 'Copiar ligação']);
  step('Shift nos dois sentidos, selecionar tudo e menus do botão direito');

  // Apagar e anular: no aviso e com ⌘Z.
  await row(111).click();
  await page.keyboard.press('Backspace');
  await toast('Mensagem movida para o Lixo do webmail.');
  assert.ok(!inbox[111]);
  await shot(page, '3-anular');
  await page.getByRole('button', { name: 'Anular' }).click();
  await toast('Mensagem reposta na pasta Caixa de Entrada.');
  const back = Object.keys(inbox).find((id) => inbox[id].subject === 'Atas');
  await page.waitForSelector(`.msg[data-id="${back}"][aria-selected="true"]`);
  await page.click('#btn-spam');
  await toast('Mensagem marcada como spam no webmail.');
  await command('undo');
  await toast('Mensagem reposta na pasta Caixa de Entrada.');
  assert.ok(Object.values(inbox).some((m) => m.subject === 'Atas'));
  await page.waitForTimeout(100);
  await command('undo');
  await toast('Não há nada para anular.');
  step('anular apagar e spam');

  // Janela própria: apagar aí fecha-a e o aviso aparece na principal.
  await row(105).dblclick();
  let win = watch(await pageAt(app, 'solo=1'));
  await win.frameLocator('#m-body').getByText('Consegues ligar-me').waitFor();
  await win.waitForFunction(() => document.title === '(sem assunto)');
  assert.ok(await win.isHidden('#sidebar'));
  await shot(win, '4-janela');
  await Promise.all([win.waitForEvent('close'), win.keyboard.press('Backspace')]);
  await toast('Mensagem movida para o Lixo do webmail.');
  assert.ok(!inbox[105]);
  step('mensagem em janela própria');

  // Um resultado de pesquisa em janela própria continua legível depois de limpar a pesquisa.
  await page.fill('#search', 'Antiga 3');
  await page.press('#search', 'Enter');
  await page.locator('#search-status').getByText(/^11 mensagens encontradas nesta pasta/).waitFor();
  await page.locator('.msg', { hasText: 'Antiga 3' }).last().dblclick();
  win = watch(await pageAt(app, 'solo=1'));
  await win.frameLocator('#m-body').getByText(/^Texto 3/).waitFor();
  await page.press('#search', 'Escape');
  await page.waitForSelector('.msg[data-id="104"]');
  await sync();
  assert.match(await win.frameLocator('#m-body').locator('body').textContent(), /Texto 3/);
  const before = Object.keys(inbox).length;
  await win.keyboard.press('Backspace');
  await win.locator('#toast').getByText('A mensagem não foi apagada. Repita a pesquisa e tente de novo.').waitFor();
  assert.equal(Object.keys(inbox).length, before);
  await win.close();
  step('resultado de pesquisa em janela própria');

  // Lixo: repor. Rascunhos: continuar no webmail. Enviados: o destinatário.
  await page.locator('#folders button', { hasText: 'Lixo' }).click();
  await page.locator('.msg').first().click();
  assert.deepEqual([await page.isHidden('#btn-spam'), await page.isVisible('#btn-restore')], [true, true]);
  await page.click('#btn-restore');
  await toast('Mensagem reposta na Caixa de Entrada.');
  assert.equal(Object.keys(trash).length, 0);
  await page.locator('#folders button', { hasText: 'Enviados' }).click();
  await row(301).click();
  assert.equal(await row(301).locator('.from').textContent(), 'Para: Rui');
  await page.locator('#m-people').getByText('Rui <rui@exemplo.pt>').waitFor();
  assert.equal(await page.textContent('#m-from'), 'Utilizador Teste');
  await page.locator('#folders button', { hasText: 'Rascunhos' }).click();
  await row(300).click();
  assert.deepEqual([await page.isVisible('#btn-continue'), await page.isHidden('#btn-reply')], [true, true]);
  await shot(page, '5-rascunhos');
  await page.keyboard.press('Enter');
  win = await pageAt(app, '/v7/#/messages/');
  assert.match(win.url(), /\/300$/);
  await win.close();
  step('repor do Lixo, continuar um rascunho e destinatário nos Enviados');

  // Procurar: letra só, seta para o primeiro resultado e voltar à mensagem que estava aberta.
  await page.locator('#folders button', { hasText: 'Caixa de Entrada' }).click();
  await row(104).click();
  await page.fill('#search', 'z');
  await page.getByText('Escreva pelo menos 2 letras para procurar na pasta toda.').waitFor();
  await page.fill('#search', 'Antiga 3');
  await page.press('#search', 'Enter');
  await page.waitForFunction(() => document.activeElement.id === 'messages');
  await page.locator('#search-status').getByText(/^11 mensagens encontradas nesta pasta/).waitFor();
  assert.equal((await chosen()).length, 1);
  await page.press('#search', 'Escape');
  await row(104).click();
  await page.fill('#search', 'inexistente');
  await page.getByText('Nenhuma mensagem encontrada nesta pasta.').first().waitFor();
  await page.press('#search', 'Escape');
  await page.waitForSelector('.msg[data-id="104"][aria-selected="true"]').catch(() => assert.fail('volta à mensagem aberta antes'));
  await page.getByText('De / Para').click();
  await page.fill('#search', 'orçamento');
  await page.getByRole('button', { name: 'Procurar em Texto' }).click();
  await page.getByText('1 mensagem encontrada nesta pasta.').waitFor();
  await page.press('#search', 'ArrowDown');
  assert.deepEqual([await chosen(), await focus()], [['101'], 'messages']);
  step('pesquisa com o teclado');

  // Um aviso de correio novo abre a mensagem mesmo que ela não esteja à vista.
  await app.evaluate(({ BrowserWindow }, folder) => {
    BrowserWindow.getAllWindows()[0].webContents.send('open-message', folder, { id: '2', subject: 'Antiga 2', from: { name: 'Arquivo', email: 'arquivo@exemplo.pt' }, date: '01/02/2020', unread: false });
  }, FOLDER.inbox);
  await body.getByText('Texto 2').waitFor();
  assert.equal(await page.inputValue('#search'), '');
  assert.equal(await row(2).count(), 0);
  step('o aviso de correio novo abre a mensagem fora da lista');

  // Pré-visualizações para lá das primeiras 30.
  await page.evaluate(() => { document.querySelector('#scroller').scrollTop = 1e6; });
  await page.waitForFunction(() => document.querySelector('.msg:last-child .snippet').textContent);
  step('pré-visualiza o que está à vista');

  // Sem ligação: diz o que falta, e o aviso sai assim que um pedido resulta.
  mock.state.down = true;
  await page.locator('#folders button', { hasText: 'Família' }).click();
  await page.getByText('Esta pasta ainda não foi guardada neste computador.').waitFor();
  assert.equal(await page.textContent('#banner-text'), 'Sem ligação ao SAPO Mail.');
  await shot(page, '6-sem-ligacao');
  mock.state.down = false;
  await page.locator('#folders button', { hasText: 'Caixa de Entrada' }).click();
  await page.waitForFunction(() => document.querySelector('#banner').hidden);
  await row(104).click();
  mock.state.down = true;
  await page.click('#btn-remove');
  await toast(/^A mensagem não foi apagada\. Sem ligação/);
  mock.state.down = false;
  await page.click('#btn-read');
  await page.waitForFunction(() => document.querySelector('#banner').hidden);
  step('sem ligação: avisos certos e recuperação imediata');

  // Definições: fechar não perde o que se escreveu.
  await page.click('#btn-settings');
  await page.fill('#cred-user', 'utilizador@sapo.pt');
  await page.click('#set-close');
  await page.getByText('Falta a palavra-passe. Para fechar sem guardar, carregue em Esc.').waitFor();
  assert.equal(await focus(), 'cred-pass');
  await page.fill('#cred-pass', 'segredo');
  await page.click('#set-close');
  await toast('Dados de acesso guardados.');
  assert.ok(await page.isHidden('#settings'));
  assert.equal(await page.evaluate(() => window.correio.settings().then((s) => s.user)), 'utilizador@sapo.pt');
  step('fechar as Definições guarda os dados de acesso');

  // Fechar a janela deixa a app a verificar o correio; abri-la de novo mostra a mesma janela.
  const mainShown = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible());
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  assert.equal(await mainShown(), false);
  inbox[114] = { ...inbox[112], subject: 'Com a janela fechada' };
  await sync();
  await app.evaluate(({ app: a }) => a.emit('second-instance'));
  assert.equal(await mainShown(), true);
  await row(114).waitFor();
  if (process.platform === 'linux') {
    assert.equal(await page.getAttribute('#btn-reply', 'title'), 'Responder (Ctrl+R)');
    const autostart = path.join(data, 'config', 'autostart', 'correio.desktop');
    await page.evaluate(() => window.correio.changeSettings({ openAtLogin: true }));
    assert.ok(fs.existsSync(autostart));
    await page.evaluate(() => window.correio.changeSettings({ openAtLogin: false }));
    assert.ok(!fs.existsSync(autostart));
  }
  step('continua em segundo plano e abre ao iniciar a sessão');

  // Escrever: o erro leva ao campo certo; ⌘S guarda nos Rascunhos.
  await page.click('#btn-compose');
  win = watch(await pageAt(app, 'compose.html'));
  await win.waitForFunction(() => !document.querySelector('#btn-send').disabled);
  await win.fill('#to', 'rui@exemplo.pt, marta@exemplo');
  await win.fill('#subject', 'Com erro');
  assert.equal(await win.title(), 'Com erro');
  await win.click('#btn-send');
  await win.getByText('O endereço "marta@exemplo" não é válido.').first().waitFor();
  assert.deepEqual(await win.evaluate(() => { const i = document.activeElement; return [i.id, i.value.slice(i.selectionStart, i.selectionEnd), i.getAttribute('aria-invalid')]; }), ['to', 'marta@exemplo', 'true']);
  await win.locator('#to').press('End');
  await win.locator('#to').pressSequentially('.pt, pess');
  await win.locator('#suggestions li').first().waitFor();
  assert.deepEqual(await win.evaluate(() => ['aria-expanded', 'aria-activedescendant'].map((a) => document.querySelector('#to').getAttribute(a))), ['true', 'suggestion-0']);
  await win.press('#to', 'Enter');
  await shot(win, '7-escrever');
  await Promise.all([win.waitForEvent('close'), app.evaluate(({ Menu, BrowserWindow, app: a }) => {
    // Num ambiente sem gestor de janelas o foco pode não estar na janela de escrita.
    const compose = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('compose.html'));
    globalThis.realFocus = BrowserWindow.getFocusedWindow;
    BrowserWindow.getFocusedWindow = () => compose;
    a.emit('browser-window-focus');
    Menu.getApplicationMenu().items.flatMap((i) => i.submenu.items).find((i) => i.label === 'Guardar rascunho e fechar').click();
  })]);
  await toast('Rascunho guardado no webmail.');
  assert.equal(mock.state.drafts.at(-1).subject, 'Com erro');
  step('erro no campo certo, sugestões e ⌘S guarda o rascunho');

  // Se a app for abaixo, o que se estava a escrever volta a abrir.
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getFocusedWindow = globalThis.realFocus; });
  await row(104).click();
  await page.click('#btn-reply');
  win = watch(await pageAt(app, 'compose.html'));
  await win.waitForFunction(() => !document.querySelector('#btn-send').disabled);
  await win.fill('#text', 'não se pode perder');
  // Outra resposta, a um resultado que só existe enquanto durar a pesquisa.
  await page.fill('#search', 'Antiga 3');
  await page.press('#search', 'Enter');
  await page.locator('#search-status').getByText(/^11 mensagens encontradas nesta pasta/).waitFor();
  await page.locator('.msg', { hasText: 'Antiga 3' }).last().click();
  await body.getByText(/^Texto 3/).waitFor();
  const [second] = await Promise.all([app.waitForEvent('window'), page.click('#btn-reply')]);
  await second.waitForFunction(() => !document.querySelector('#btn-send').disabled);
  await second.fill('#text', 'resposta sem original');
  const kept = path.join(data, 'por-enviar');
  for (let i = 0; i < 60 && !(fs.existsSync(kept) && fs.readdirSync(kept).length === 2); i++) await page.waitForTimeout(100);
  assert.equal(fs.readdirSync(kept).length, 2);
  await page.waitForTimeout(2500); // o último texto só vai para o disco na cópia seguinte
  app.process().kill('SIGKILL');
  await new Promise((r) => setTimeout(r, 500));
  app = await launch();
  page = watch(await pageAt(app, 'index.html'));
  const restored = async (text) => {
    for (let i = 0; i < 80; i++) {
      for (const w of app.windows().filter((x) => x.url().includes('compose.html'))) {
        if (await w.inputValue('#text').catch(() => '') === text) return watch(w);
      }
      await page.waitForTimeout(100);
    }
    throw new Error(`não voltou a abrir: ${text}`);
  };
  win = await restored('resposta sem original');
  await win.locator('#status').getByText('A mensagem original já não está disponível: a citação e os anexos dela não seguem.').waitFor();
  assert.deepEqual([await win.inputValue('#to'), await win.isEnabled('#btn-send')], ['Arquivo <arquivo@exemplo.pt>', true]);
  await Promise.all([win.waitForEvent('close'), win.click('#btn-send')]);
  win = await restored('não se pode perder');
  await win.getByText('Esta mensagem ficou por enviar da última vez.').first().waitFor();
  assert.deepEqual([await win.inputValue('#text'), await win.inputValue('#to')], ['não se pode perder', 'Águas do Concelho <faturas@exemplo.pt>']);
  await win.frameLocator('#quote-preview').getByText('Citando Águas do Concelho').waitFor();
  await win.getByText('As imagens seguem na mensagem, mas não são carregadas aqui.').waitFor();
  await shot(win, '8-recuperada');
  await Promise.all([win.waitForEvent('close'), win.click('#btn-send')]);
  assert.match(mock.state.sent.at(-1).html, /não se pode perder.*Citando/s);
  assert.deepEqual(fs.readdirSync(kept), []);
  step('o que se estava a escrever volta depois de uma falha');

  assert.deepEqual(errors, []);
  await app.close();
  mock.stop();
  fs.rmSync(data, { recursive: true, force: true });
  process.exit(0);
})().catch((e) => { console.error('✗', e); process.exit(1); });

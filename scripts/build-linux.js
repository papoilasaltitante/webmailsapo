'use strict';
// Cria dist/correio_<versão>_amd64.deb (Ubuntu, Debian, Mint). Uso: npm run dist:linux. Precisa do dpkg-deb.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { version } = require('../package.json');

const root = path.join(__dirname, '..');
const out = path.join(root, 'dist');

(async () => {
  const { packager } = await import('@electron/packager');
  const [dir] = await packager({
    dir: root, out, overwrite: true, platform: 'linux', arch: 'x64', name: 'Correio', executableName: 'correio', asar: true,
    ignore: [/^\/(test|scripts|dist)($|\/)/, /^\/assets\/icon\.(icns|svg)$/, /^\/README\.md$/, /^\/\.gitignore$/],
  });
  const stage = path.join(out, 'deb');
  fs.rmSync(stage, { recursive: true, force: true });
  const write = (name, text, mode = 0o644) => {
    const target = path.join(stage, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
    fs.chmodSync(target, mode);
  };
  fs.mkdirSync(path.join(stage, 'opt'), { recursive: true });
  fs.renameSync(dir, path.join(stage, 'opt', 'correio'));
  // O packager cria a pasta só para quem a construiu.
  execFileSync('chmod', ['-R', 'a+rX,go-w', path.join(stage, 'opt')]);
  // O Ubuntu 24.04 limita o isolamento por espaços de nomes: o Chromium usa este auxiliar, que tem de ser do root.
  fs.chmodSync(path.join(stage, 'opt', 'correio', 'chrome-sandbox'), 0o4755);
  fs.mkdirSync(path.join(stage, 'usr', 'bin'), { recursive: true });
  fs.symlinkSync('/opt/correio/correio', path.join(stage, 'usr', 'bin', 'correio'));
  write('usr/share/icons/hicolor/512x512/apps/correio.png', fs.readFileSync(path.join(root, 'assets', 'icon.png')));
  write('usr/share/applications/correio.desktop', `[Desktop Entry]
Type=Application
Name=Correio
Comment=Ler e enviar o correio do SAPO
Exec=/opt/correio/correio
Icon=correio
Categories=Network;Email;
StartupWMClass=correio
StartupNotify=true
`);
  const size = execFileSync('du', ['-sk', stage]).toString().split('\t')[0];
  write('DEBIAN/control', `Package: correio
Version: ${version}
Architecture: amd64
Maintainer: Correio <noreply@example.com>
Installed-Size: ${size}
Depends: libasound2 | libasound2t64, libatspi2.0-0 | libatspi2.0-0t64, libcups2 | libcups2t64, libgbm1, libgtk-3-0 | libgtk-3-0t64, libnotify4, libnss3, libsecret-1-0, libxtst6, xdg-utils
Recommends: gnome-keyring | kwalletmanager
Section: mail
Priority: optional
Description: Cliente de correio para o SAPO Mail
 Mostra o SAPO Mail numa app clássica, através do webmail. Projeto pessoal, sem ligação ao SAPO.
`);
  const deb = path.join(out, `correio_${version}_amd64.deb`);
  execFileSync('dpkg-deb', ['--build', '--root-owner-group', stage, deb], { stdio: 'inherit' });
  fs.rmSync(stage, { recursive: true });
})().catch((err) => { console.error(err); process.exit(1); });

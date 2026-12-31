'use strict';
// "Abrir ao iniciar a sessão" em Linux: um ficheiro em ~/.config/autostart, comum a todos os ambientes.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const target = () => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'autostart', 'correio.desktop');

/** Regras de escape do campo Exec dos ficheiros .desktop. */
const quote = (p) => `"${p.replace(/["`$\\]/g, '\\$&').replace(/\\/g, '\\\\').replace(/%/g, '%%')}"`;

const enabled = () => fs.existsSync(target());

function set(on, executable) {
  if (!on) { fs.rmSync(target(), { force: true }); return; }
  fs.mkdirSync(path.dirname(target()), { recursive: true });
  fs.writeFileSync(target(), `[Desktop Entry]\nType=Application\nName=Correio\nExec=${quote(executable)}\nIcon=correio\n`);
}

module.exports = { enabled, set, quote };

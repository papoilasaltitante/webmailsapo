'use strict';
// Moldura das janelas. No Mac, a barra de título junta-se à da app; em Linux fica a do sistema.
const path = require('node:path');

const icon = path.join(__dirname, '..', 'assets', 'icon.png');
const frame = process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' } : { icon };

module.exports = { frame, icon };

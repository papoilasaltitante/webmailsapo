'use strict';
// Gera assets/icon.icns a partir de assets/icon.svg (precisa do Playwright).
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const dir = path.join(__dirname, '..', 'assets');
const TYPES = { icp4: 16, icp5: 32, ic07: 128, ic08: 256, ic09: 512, ic10: 1024, ic11: 32, ic12: 64, ic13: 256, ic14: 512 };

(async () => {
  const svg = fs.readFileSync(path.join(dir, 'icon.svg'), 'utf8');
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const png = {};
  for (const size of new Set(Object.values(TYPES))) {
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(`<style>*{margin:0}svg{display:block;width:100vw;height:100vh}</style>${svg}`);
    png[size] = await page.screenshot({ omitBackground: true });
  }
  await browser.close();
  const chunks = Object.entries(TYPES).map(([type, size]) => {
    const head = Buffer.alloc(8);
    head.write(type, 0, 'ascii');
    head.writeUInt32BE(png[size].length + 8, 4);
    return Buffer.concat([head, png[size]]);
  });
  const body = Buffer.concat(chunks);
  const head = Buffer.alloc(8);
  head.write('icns', 0, 'ascii');
  head.writeUInt32BE(body.length + 8, 4);
  fs.writeFileSync(path.join(dir, 'icon.icns'), Buffer.concat([head, body]));
  fs.writeFileSync(path.join(dir, 'icon.png'), png[512]);
})();

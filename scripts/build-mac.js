'use strict';
// Cria dist/Correio-<arquitetura>.zip. Uso: npm run dist [arm64|x64]
// No Mac assina com o codesign; noutro sistema precisa do rcodesign (variável RCODESIGN).
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const root = path.join(__dirname, '..');
const arch = process.argv[2] || process.arch;

(async () => {
  const { packager } = await import('@electron/packager');
  const [dir] = await packager({
    dir: root, out: path.join(root, 'dist'), overwrite: true, platform: 'darwin', arch,
    name: 'Correio', appBundleId: 'pt.local.correio', appCategoryType: 'public.app-category.email',
    icon: path.join(root, 'assets', 'icon.icns'), asar: true,
    // Os anexos gravados ficam assinalados como vindos da Internet, para o macOS os verificar ao abrir.
    extendInfo: { LSFileQuarantineEnabled: true },
    ignore: [/^\/(test|scripts|dist|assets)($|\/)/, /^\/README\.md$/, /^\/\.gitignore$/],
  });
  const bundle = path.join(dir, 'Correio.app');
  // Assinatura local ("ad hoc"): sem ela, os Mac com chip Apple recusam abrir a app.
  if (process.platform === 'darwin') {
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', bundle], { stdio: 'inherit' });
  } else {
    execFileSync(process.env.RCODESIGN || 'rcodesign', ['sign', bundle], { stdio: 'pipe' });
  }
  const zip = path.join(root, 'dist', `Correio-${arch}.zip`);
  execFileSync('rm', ['-f', zip]);
  execFileSync('zip', ['-qry', zip, 'Correio.app'], { cwd: dir });
  console.log(zip);
})().catch((err) => { console.error(err.stderr?.toString() || err); process.exit(1); });

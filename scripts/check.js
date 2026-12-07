const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');

function collectJsFiles(dirRel) {
  const full = path.join(root, dirRel);
  if (!fs.existsSync(full)) return [];
  return fs
    .readdirSync(full)
    .filter((f) => f.endsWith('.js'))
    .map((f) => path.join(full, f));
}

function runSyntaxChecks() {
  const files = [
    ...collectJsFiles('electron'),
    ...collectJsFiles('src'),
    ...collectJsFiles('scripts'),
    ...collectJsFiles('tests')
  ];
  for (const f of files) {
    execFileSync(process.execPath, ['--check', f], { stdio: 'inherit' });
  }
  console.log(`[check] Syntax OK (${files.length} JS files)`);
}

function runIpcAndDomChecks() {
  const html = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(root, 'src/app.js'), 'utf8');
  const mainJs = fs.readFileSync(path.join(root, 'electron/main.js'), 'utf8');
  const preloadJs = fs.readFileSync(path.join(root, 'electron/preload.js'), 'utf8');

  // 1. IPC symmetry: main.js <-> preload.js <-> app.js
  const mainIpc = new Set([...mainJs.matchAll(/ipcMain\.handle\(['"]([^'"]+)['"]/g)].map((m) => m[1]));
  const preloadIpc = new Set([...preloadJs.matchAll(/ipcRenderer\.invoke\(['"]([^'"]+)['"]/g)].map((m) => m[1]));

  const missingInPreload = [...mainIpc].filter((x) => !preloadIpc.has(x));
  const missingInMain = [...preloadIpc].filter((x) => !mainIpc.has(x));
  if (missingInPreload.length || missingInMain.length) {
    throw new Error(
      `IPC mismatch: in main only=[${missingInPreload.join(', ')}], in preload only=[${missingInMain.join(', ')}]`
    );
  }

  const preloadMethods = [...preloadJs.matchAll(/^\s{2}([a-zA-Z0-9_]+):\s*\(/gm)].map((m) => m[1]);
  const unusedPreload = preloadMethods.filter((m) => !new RegExp(`\\bapi\\.${m}\\b`).test(appJs));
  if (unusedPreload.length) {
    throw new Error(`Unused preload API methods in src/app.js: [${unusedPreload.join(', ')}]`);
  }

  // 2. DOM ID integrity: every $('id') in src/app.js must exist in index.html or be dynamically rendered in app.js
  const knownIds = new Set([
    ...[...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]),
    ...[...appJs.matchAll(/\bid="([^"$]+)"/g)].map((m) => m[1])
  ]);
  const referencedIds = new Set([...appJs.matchAll(/\$\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]));
  const missingIds = [...referencedIds].filter((id) => !knownIds.has(id));
  if (missingIds.length) {
    throw new Error(`DOM IDs referenced by $() in src/app.js not found: [${missingIds.join(', ')}]`);
  }

  console.log(`[check] IPC symmetry (${mainIpc.size} channels) & DOM IDs (${referencedIds.size} refs) OK`);
}

function runSecretScan() {
  const scanFiles = [
    ...collectJsFiles('electron'),
    ...collectJsFiles('src'),
    ...collectJsFiles('scripts'),
    path.join(root, 'src/index.html'),
    path.join(root, 'package.json'),
    path.join(root, 'README.md')
  ].filter((f) => fs.existsSync(f));

  const forbiddenPattern = /\bsk-[A-Za-z0-9]{16,}\b/;
  const leaks = [];
  for (const f of scanFiles) {
    if (path.basename(f) === 'check.js') continue;
    const text = fs.readFileSync(f, 'utf8');
    const lines = text.split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (forbiddenPattern.test(line)) {
        leaks.push(`${path.relative(root, f)}:${idx + 1}`);
      }
    });
  }
  if (leaks.length) {
    throw new Error(`Possible hardcoded API key detected at: ${leaks.join(', ')}`);
  }
  console.log(`[check] Secret scan OK (${scanFiles.length} files)`);
}

runSyntaxChecks();
runIpcAndDomChecks();
runSecretScan();
console.log('[check] ALL CHECKS PASSED');

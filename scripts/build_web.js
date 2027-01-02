#!/usr/bin/env node
'use strict';

/**
 * Shared PWA, Capacitor Android & Tauri Windows Web Bundle Assembler (v1.44)
 * Usage: node scripts/build_web.js <output_dir> [build_sha]
 * - Reads APP_NAME, APP_SUBTITLE, APP_VERSION from Code.gs (single source of truth).
 * - Stamps APP_VERSION into both index.html and pwa-config.js.
 * - Auto-populates OAUTH_REDIRECT_URI from GITHUB_REPOSITORY when unset in pwa-config.js.
 * - Bundles local Chart.js and Font Awesome into vendor/ when installed via npm,
 *   guaranteeing 100% offline charts & icons on PWA, Android APK, and Windows Desktop.
 * - Injects strict Content-Security-Policy <meta> tag for PWA/APK/Desktop builds.
 */
const fs = require('fs');
const path = require('path');

const outDir = process.argv[2] || '_site';
const buildSha = (process.argv[3] || process.env.GITHUB_SHA || 'local').slice(0, 8);

const codeGs = fs.readFileSync('Code.gs', 'utf8');
const pick = (name, fallback) => {
  const m = codeGs.match(new RegExp('const\\s+' + name + '\\s*=\\s*"([^"]+)"'));
  return m ? m[1] : fallback;
};

const appName = pick('APP_NAME', 'OpenMoneybook');
const appSubtitle = pick('APP_SUBTITLE', 'Personal Finance & Freedom');
const appVersion = pick('APP_VERSION', '1.51.1');

const cspPolicy = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://accounts.google.com https://apis.google.com https://cdnjs.cloudflare.com https://cdn.sheetjs.com",
  "style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com https://fonts.googleapis.com",
  "font-src 'self' data: https://cdnjs.cloudflare.com https://fonts.gstatic.com",
  "img-src 'self' data: blob: https://lh3.googleusercontent.com",
  "connect-src 'self' ipc: http://ipc.localhost https://ipc.localhost https://api.github.com http://127.0.0.1:* https://sheets.googleapis.com https://www.googleapis.com https://accounts.google.com https://oauth2.googleapis.com https://cdnjs.cloudflare.com https://cdn.sheetjs.com",
  "worker-src 'self' blob: https://cdnjs.cloudflare.com",
  "frame-src https://accounts.google.com https://docs.google.com",
  "object-src 'none'",
  "base-uri 'self'"
].join('; ');

const cspMeta = '  <meta http-equiv="Content-Security-Policy" content="' + cspPolicy + '">\n';

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(path.join(outDir, 'icons'), { recursive: true });

let html = fs.readFileSync('Index.html', 'utf8').replace('id="buildStamp">local','id="buildStamp">'+buildSha.replace(/[^a-z0-9_-]/gi,''));
html = html
  .replace(/__APP_NAME__/g, appName)
  .replace(/__APP_SUBTITLE__/g, appSubtitle)
  .replace(/__APP_VERSION__/g, appVersion);

// Bundle local offline vendor assets (Chart.js + Font Awesome) when installed via npm
const bundledVendorPaths = [];
const chartSrc = path.join('node_modules', 'chart.js', 'dist', 'chart.umd.js');
if (fs.existsSync(chartSrc)) {
  fs.mkdirSync(path.join(outDir, 'vendor'), { recursive: true });
  fs.copyFileSync(chartSrc, path.join(outDir, 'vendor', 'chart.umd.min.js'));
  html = html.replace(
    /<script[^>]*src="https:\/\/cdnjs\.cloudflare\.com\/ajax\/libs\/Chart\.js\/[^"]+"[^>]*><\/script>/i,
    '<script src="./vendor/chart.umd.min.js"></script>'
  );
  bundledVendorPaths.push('./vendor/chart.umd.min.js');
}

const faCssSrc = path.join('node_modules', '@fortawesome', 'fontawesome-free', 'css', 'all.min.css');
const faFontsSrc = path.join('node_modules', '@fortawesome', 'fontawesome-free', 'webfonts');
if (fs.existsSync(faCssSrc) && fs.existsSync(faFontsSrc)) {
  fs.mkdirSync(path.join(outDir, 'vendor', 'fa', 'css'), { recursive: true });
  fs.mkdirSync(path.join(outDir, 'vendor', 'fa', 'webfonts'), { recursive: true });
  fs.copyFileSync(faCssSrc, path.join(outDir, 'vendor', 'fa', 'css', 'all.min.css'));
  bundledVendorPaths.push('./vendor/fa/css/all.min.css');
  fs.readdirSync(faFontsSrc).forEach((wf) => {
    if (wf.endsWith('.woff2') || wf.endsWith('.ttf')) {
      fs.copyFileSync(path.join(faFontsSrc, wf), path.join(outDir, 'vendor', 'fa', 'webfonts', wf));
      if (wf.endsWith('.woff2')) bundledVendorPaths.push('./vendor/fa/webfonts/' + wf);
    }
  });
  html = html.replace(
    /<link[^>]*href="https:\/\/cdnjs\.cloudflare\.com\/ajax\/libs\/font-awesome\/[^"]+"[^>]*>/i,
    '<link rel="stylesheet" href="./vendor/fa/css/all.min.css">'
  );
}

// Bundle local offline Inter font (.woff2 weights 400-800) when @fontsource/inter is installed via npm
const interFilesDir = path.join('node_modules', '@fontsource', 'inter', 'files');
if (fs.existsSync(interFilesDir)) {
  const interOutDir = path.join(outDir, 'vendor', 'inter');
  fs.mkdirSync(interOutDir, { recursive: true });
  const weights = [400, 500, 600, 700, 800];
  const cssRules = [];
  weights.forEach((w) => {
    const latinFile = `inter-latin-${w}-normal.woff2`;
    const latinSrc = path.join(interFilesDir, latinFile);
    if (fs.existsSync(latinSrc)) {
      fs.copyFileSync(latinSrc, path.join(interOutDir, latinFile));
      bundledVendorPaths.push('./vendor/inter/' + latinFile);
      cssRules.push(
        `@font-face { font-family: 'Inter'; font-style: normal; font-weight: ${w}; font-display: swap; src: url('./${latinFile}') format('woff2'); }`
      );
    }
  });
  if (cssRules.length > 0) {
    fs.writeFileSync(path.join(interOutDir, 'inter.css'), cssRules.join('\n') + '\n', 'utf8');
    bundledVendorPaths.push('./vendor/inter/inter.css');
    html = html.replace(
      /<link[^>]*href="https:\/\/fonts\.googleapis\.com\/css2\?family=Inter[^"]*"[^>]*>/i,
      '<link rel="stylesheet" href="./vendor/inter/inter.css">'
    );
  }
}

if (!html.includes('http-equiv="Content-Security-Policy"')) {
  html = html.replace('<meta charset="UTF-8">', '<meta charset="UTF-8">\n' + cspMeta);
}

if (/^[\w.-]+\/[\w.-]+$/.test(process.env.GITHUB_REPOSITORY||'')) {
  html=html.replaceAll('nskaran00/FinanceAppTest',process.env.GITHUB_REPOSITORY);
}
if(path.basename(outDir)==='www'||process.env.OMB_LINUX_BUILD==='1'){
  html=html.replace(/loadScript\('([.][/]((?:pwa-config|sheets-api)[.]js))'\)/g, "loadScript('$1?v="+appVersion+"')");
}
fs.writeFileSync(path.join(outDir, 'index.html'), html, 'utf8');

// Stamp APP_VERSION (and auto OAUTH_REDIRECT_URI from GITHUB_REPOSITORY if blank) into pwa-config.js
let pwaCfg = fs.readFileSync('pwa-config.js', 'utf8');
const desktopClient=process.env.OMB_WINDOWS_CLIENT_ID||'';
if(desktopClient&&!/^[a-zA-Z0-9-]+[.]apps[.]googleusercontent[.]com$/.test(desktopClient))throw Error('Invalid Windows desktop client ID');
pwaCfg=pwaCfg.replace("WINDOWS_DESKTOP_CLIENT_ID: ''","WINDOWS_DESKTOP_CLIENT_ID: '"+desktopClient+"'")
 .replace('ANDROID_NATIVE_AUTH: false','ANDROID_NATIVE_AUTH: '+(process.env.OMB_ANDROID_AUTH==='true'));
pwaCfg = pwaCfg.replace(/APP_VERSION:\s*['"][^'"]*['"]/, "APP_VERSION: '" + appVersion + "'");
const ghRepo = process.env.GITHUB_REPOSITORY || '';
if (ghRepo && ghRepo.includes('/')) {
  const parts = ghRepo.split('/');
  const owner = parts[0].toLowerCase();
  const repo = parts[1];
  const autoRedirect = (repo.toLowerCase() === owner + '.github.io')
    ? ('https://' + owner + '.github.io/oauth-callback.html')
    : ('https://' + owner + '.github.io/' + repo + '/oauth-callback.html');
  if (/var\s+fallbackRedirect\s*=\s*['"][^'"]*['"];/.test(pwaCfg)) {
    pwaCfg = pwaCfg.replace(/var\s+fallbackRedirect\s*=\s*['"][^'"]*['"];/, "var fallbackRedirect = '" + autoRedirect + "';");
  } else if (/OAUTH_REDIRECT_URI:\s*['"]['"]/.test(pwaCfg)) {
    pwaCfg = pwaCfg.replace(/OAUTH_REDIRECT_URI:\s*['"]['"]/, "OAUTH_REDIRECT_URI: '" + autoRedirect + "'");
  }
}
fs.writeFileSync(path.join(outDir, 'pwa-config.js'), pwaCfg, 'utf8');

['manifest.json', 'oauth-callback.html'].forEach((f) => {
  if (fs.existsSync(f)) fs.copyFileSync(f, path.join(outDir, f));
});
if (fs.existsSync('sheets-api.js')) {
  let apiJs = fs.readFileSync('sheets-api.js', 'utf8');
  apiJs = apiJs.replace(/\/\* __OMB_TEST_HOOKS_START__ \*\/[\s\S]*?\/\* __OMB_TEST_HOOKS_END__ \*\//g, '');
  fs.writeFileSync(path.join(outDir, 'sheets-api.js'), apiJs, 'utf8');
}

let sw = fs.readFileSync('sw.js', 'utf8').replace(/__BUILD_SHA__/g, buildSha);
if (bundledVendorPaths.length > 0) {
  const vendorEntries = bundledVendorPaths.map((p) => "  '" + p + "'").join(',\n');
  sw = sw.replace("  './oauth-callback.html',", "  './oauth-callback.html',\n" + vendorEntries + ",");
}


fs.readdirSync('icons').forEach((f) => {
  if (f.endsWith('.png')) fs.copyFileSync(path.join('icons', f), path.join(outDir, 'icons', f));
});

const crypto=require('node:crypto');
const hashes={};
for(const file of fs.readdirSync(outDir,{recursive:true}).sort()) {
  if(file==='sw.js'||file==='.nojekyll')continue;
  const full=path.join(outDir,file);
  if(!fs.statSync(full).isFile()) continue;
  hashes['./'+file.replace(/\\/g,'/')]=crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
}
hashes['./']=hashes['./index.html'];
const revision=crypto.createHash('sha256').update(JSON.stringify(hashes)).digest('hex').slice(0,12);
sw=sw.replace('const CORE_HASHES = {};','const CORE_HASHES = '+JSON.stringify(hashes)+';')
  .replace("const BUILD_STAMP = '"+buildSha+"';","const BUILD_STAMP = '"+buildSha+"-"+revision+"';");
fs.writeFileSync(path.join(outDir,'sw.js'),sw,'utf8');
fs.writeFileSync(path.join(outDir, '.nojekyll'), '', 'utf8');
console.log(`Built ${outDir}/ bundle for ${appName} v${appVersion} (sha=${buildSha}, bundledVendor=${bundledVendorPaths.length})`);

// Native builds already contain the web assets. Retire only the old shell caches.
if(path.basename(outDir)==='www'||process.env.OMB_LINUX_BUILD==='1'){
  fs.writeFileSync(path.join(outDir,'sw.js'),`self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil((async()=>{
  await self.clients.claim();
  await Promise.all((await caches.keys()).filter(k=>k.startsWith('openmoneybook-shell-')||k.startsWith('openmoneybook-cdn-')).map(k=>caches.delete(k)));
  await self.registration.unregister();
})()));`);
}

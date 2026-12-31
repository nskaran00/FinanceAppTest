#!/usr/bin/env node
'use strict';

/**
 * Shared PWA & Capacitor Android Web Bundle Assembler (v1.42)
 * Usage: node scripts/build_web.js <output_dir> [build_sha]
 * - Reads APP_NAME, APP_SUBTITLE, APP_VERSION from Code.gs (single source of truth).
 * - Stamps APP_VERSION into both index.html and pwa-config.js.
 * - Auto-populates OAUTH_REDIRECT_URI from GITHUB_REPOSITORY when unset in pwa-config.js.
 * - Injects strict Content-Security-Policy <meta> tag for PWA/APK builds.
 * - Copies oauth-callback.html, manifest.json, sheets-api.js, sw.js, and icons.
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
const appVersion = pick('APP_VERSION', '1.42');

const cspPolicy = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://accounts.google.com https://apis.google.com https://cdnjs.cloudflare.com https://cdn.sheetjs.com",
  "style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com https://fonts.googleapis.com",
  "font-src 'self' data: https://cdnjs.cloudflare.com https://fonts.gstatic.com",
  "img-src 'self' data: blob: https://lh3.googleusercontent.com",
  "connect-src 'self' https://sheets.googleapis.com https://www.googleapis.com https://accounts.google.com https://oauth2.googleapis.com https://cdnjs.cloudflare.com https://cdn.sheetjs.com",
  "worker-src 'self' blob: https://cdnjs.cloudflare.com",
  "frame-src https://accounts.google.com https://docs.google.com",
  "object-src 'none'",
  "base-uri 'self'"
].join('; ');

const cspMeta = '  <meta http-equiv="Content-Security-Policy" content="' + cspPolicy + '">\n';

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(path.join(outDir, 'icons'), { recursive: true });

let html = fs.readFileSync('Index.html', 'utf8');
html = html
  .replace(/__APP_NAME__/g, appName)
  .replace(/__APP_SUBTITLE__/g, appSubtitle)
  .replace(/__APP_VERSION__/g, appVersion);

if (!html.includes('http-equiv="Content-Security-Policy"')) {
  html = html.replace('<meta charset="UTF-8">', '<meta charset="UTF-8">\n' + cspMeta);
}

fs.writeFileSync(path.join(outDir, 'index.html'), html, 'utf8');

// Stamp APP_VERSION (and auto OAUTH_REDIRECT_URI from GITHUB_REPOSITORY if blank) into pwa-config.js
let pwaCfg = fs.readFileSync('pwa-config.js', 'utf8');
pwaCfg = pwaCfg.replace(/APP_VERSION:\s*"[^"]*"/, 'APP_VERSION: "' + appVersion + '"');
const ghRepo = process.env.GITHUB_REPOSITORY || '';
if (ghRepo && ghRepo.includes('/') && /OAUTH_REDIRECT_URI:\s*""/.test(pwaCfg)) {
  const parts = ghRepo.split('/');
  const owner = parts[0].toLowerCase();
  const repo = parts[1];
  const autoRedirect = (repo.toLowerCase() === owner + '.github.io')
    ? ('https://' + owner + '.github.io/oauth-callback.html')
    : ('https://' + owner + '.github.io/' + repo + '/oauth-callback.html');
  pwaCfg = pwaCfg.replace(/OAUTH_REDIRECT_URI:\s*""/, 'OAUTH_REDIRECT_URI: "' + autoRedirect + '"');
}
fs.writeFileSync(path.join(outDir, 'pwa-config.js'), pwaCfg, 'utf8');

['manifest.json', 'sheets-api.js', 'oauth-callback.html'].forEach((f) => {
  if (fs.existsSync(f)) fs.copyFileSync(f, path.join(outDir, f));
});

const sw = fs.readFileSync('sw.js', 'utf8').replace(/__BUILD_SHA__/g, buildSha);
fs.writeFileSync(path.join(outDir, 'sw.js'), sw, 'utf8');

fs.readdirSync('icons').forEach((f) => {
  if (f.endsWith('.png')) fs.copyFileSync(path.join('icons', f), path.join(outDir, 'icons', f));
});

fs.writeFileSync(path.join(outDir, '.nojekyll'), '', 'utf8');
console.log(`Built ${outDir}/ bundle for ${appName} v${appVersion} (sha=${buildSha})`);

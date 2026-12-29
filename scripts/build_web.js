#!/usr/bin/env node
'use strict';

/**
 * Shared PWA & Capacitor Android Web Bundle Assembler (v1.39)
 * Usage: node scripts/build_web.js <output_dir> [build_sha]
 * - Reads APP_NAME, APP_SUBTITLE, APP_VERSION from Code.gs (single source of truth).
 * - Resolves __APP_NAME__, __APP_SUBTITLE__, __APP_VERSION__ placeholders in index.html.
 * - Injects strict Content-Security-Policy <meta> tag for PWA/APK builds.
 * - Stamps __BUILD_SHA__ in sw.js and writes .nojekyll.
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
const appVersion = pick('APP_VERSION', '1.39');

const cspPolicy = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://accounts.google.com https://cdnjs.cloudflare.com https://cdn.sheetjs.com",
  "style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com https://fonts.googleapis.com",
  "font-src 'self' data: https://cdnjs.cloudflare.com https://fonts.gstatic.com",
  "img-src 'self' data: blob: https://lh3.googleusercontent.com",
  "connect-src 'self' https://sheets.googleapis.com https://www.googleapis.com https://accounts.google.com https://oauth2.googleapis.com https://cdnjs.cloudflare.com https://cdn.sheetjs.com",
  "worker-src 'self' blob: https://cdnjs.cloudflare.com",
  "frame-src https://accounts.google.com",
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
['manifest.json', 'pwa-config.js', 'sheets-api.js'].forEach((f) => {
  fs.copyFileSync(f, path.join(outDir, f));
});

const sw = fs.readFileSync('sw.js', 'utf8').replace(/__BUILD_SHA__/g, buildSha);
fs.writeFileSync(path.join(outDir, 'sw.js'), sw, 'utf8');

fs.readdirSync('icons').forEach((f) => {
  if (f.endsWith('.png')) fs.copyFileSync(path.join('icons', f), path.join(outDir, 'icons', f));
});

fs.writeFileSync(path.join(outDir, '.nojekyll'), '', 'utf8');
console.log(`Built ${outDir}/ bundle for ${appName} v${appVersion} (sha=${buildSha})`);

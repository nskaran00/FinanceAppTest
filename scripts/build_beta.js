// Build in an isolated checkout. Only the generated www directory is distributed.
const fs = require('node:fs');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const stamp = (process.env.GITHUB_SHA || 'local').slice(0,8);
execFileSync(process.execPath,['scripts/build_web.js','www','beta-'+stamp],{stdio:'inherit'});
const read = f => fs.readFileSync('www/'+f,'utf8');
const write = (f,s) => fs.writeFileSync('www/'+f,s);
const manifest = JSON.parse(read('manifest.json'));
manifest.name = manifest.short_name = 'OpenMoneybook Beta';
manifest.id = './beta';
write('manifest.json', JSON.stringify(manifest,null,2));
// No OAuth bridge, callback, saved account or production release prompts in sample mode.
for (const file of ['sheets-api.js','pwa-config.js']) write(file,'// Local beta. Cloud connections disabled.\n');
write('oauth-callback.html','<!doctype html><title>OpenMoneybook Beta</title>Google sign-in is disabled in the beta.');
let html = read('index.html')
  .replaceAll('OpenMoneybook v','OpenMoneybook Beta v')
  .replaceAll('Interactive Sandbox (Local)','Beta · Local data only')
  .replaceAll('FINANCE_FREEDOM_SANDBOX_DB_V12','OMB_BETA_SANDBOX_V12')
  .replace('async function checkPublishedRelease() {','async function checkPublishedRelease() { return;')
  .replace('id="pwaSyncCard"', 'id="pwaSyncCard" hidden')
  .replace('<div class="card" id="pwaSyncCard"', '<p role="status">OpenMoneybook Beta stores test entries only on this device. Google Sheets is disabled.</p><div class="card" id="pwaSyncCard"')
  .replace('</head>', '<style>#pwaSyncCard{display:none!important}</style></head>');
assert(html.includes('Beta · Local data only') && html.includes('OMB_BETA_SANDBOX_V12'));
assert(html.includes('vendor/chart.umd.min.js') && html.includes('vendor/fa/css/all.min.css'));
write('index.html',html);
write('sw.js',read('sw.js').replaceAll('openmoneybook-shell-', 'omb-beta-shell-').replaceAll('openmoneybook-cdn-', 'omb-beta-cdn-'));

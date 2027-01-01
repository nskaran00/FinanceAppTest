'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const source = require('fs').readFileSync('sheets-api.js','utf8');
const old = { qid:'legacy', method:'insertRecord', args:[], recordIds:['same'] };
function boot(data={}, fail=false, fetch) {
  const context = {fetch,console, setTimeout, clearTimeout, localStorage:{
    getItem:k=>data[k]??null, removeItem:k=>delete data[k],
    setItem(k,v){ if(fail) throw Error('quota'); data[k]=v; }
  }};
  vm.runInNewContext(source,context);
  const app=context.OpenMoneybookPWA;
  const h=app.__testHooks;
  h.state.spreadsheetId='B';
  return {app,...h};
}
test('unbound legacy operation is preserved without a network mutation', async()=>{
  const h=boot({omb_offline_outbox_v1:JSON.stringify([old])});
  let writes=0;
  h.rpc.insertRecord=async()=>writes++;
  await h.app.flushOfflineQueue();
  assert.equal(writes,0);
  assert.equal(h.loadOutbox().length,1);
});
test('different workbook cannot see pending row markers or backup',()=>{
  const h=boot({omb_offline_outbox_v2:JSON.stringify([{...old,spreadsheetId:'A'}])});
  assert.equal(h.app.isRecordQueued('same'),false);
  assert.equal(JSON.parse(h.app.exportQueuedBackup()).queuedOperations.length,0);
});
test('storage failure cannot leave a phantom queued write',()=>{
  const h=boot({},true);
  assert.throws(()=>h.queueOfflineOp('insertRecord',[]),/STORAGE/);
  assert.equal(h.loadOutbox().length,0);
});
test('legacy operation survives two restarts before recovery',()=>{
  const data={omb_offline_outbox_v1:JSON.stringify([old])};
  boot(data);
  assert.equal(boot(data).loadOutbox().length,1);
});
const html=require('fs').readFileSync('Index.html','utf8');
function uiFunction(name){
  const start=html.indexOf('function '+name+'(');
  assert.ok(start>=0,name);
  return vm.runInNewContext('('+html.slice(start,html.indexOf('\n}',start)+2)+')');
}
test('release order is numeric and ignores non-release tags',()=>{
  const newer=uiFunction('newerRelease');
  assert.ok(newer('v1.100','1.99'));
  for(const tag of ['v1.46','v1.46.0','v1.9','v2.0-beta','https://example.com']) assert.ok(!newer(tag,'1.46'));
});
test('recovery accepts only the exact Google Sheets host',()=>{
  const id=uiFunction('sheetIdFromUrl');
  assert.equal(id('https://docs.google.com/spreadsheets/d/xyz_123/edit#gid=0'),'xyz_123');
  assert.equal(id('https://evil.example/spreadsheets/d/xyz/edit'),'');
});
test('case and whitespace in a Sheet cannot disable a true lock',()=>{
  assert.equal(uiFunction('privacyEnabled')(' TRUE '),true);
});
function fakeCloud(fetch) {
  const h=boot({},false,async(url,options)=>({
    status:200,ok:true,text:async()=>JSON.stringify(url.includes('/userinfo')?{email:'owner@example.invalid'}:await fetch(url,options))
  }));
  Object.assign(h.state,{accessToken:'fake',tokenExpiresAt:Date.now()+1000000,sheetIdMap:{Sample:1}});
  return h;
}
test('fresh start cannot attach a same-title file',async()=>{
  let lookedUp=false;
  const h=fakeCloud((url,opts)=>{
    if(url.includes('/drive/v3/files')) {lookedUp=true; return {files:[{id:'wrong'}]};}
    if(url.includes('/spreadsheets/other') || url.includes('/spreadsheets/wrong')) throw Error('wrong workbook');
    return {spreadsheetId:'new',sheets:[]};
  });
  h.state.spreadsheetId='';
  const choices=await h.app.discoverBooks();
  assert.equal(lookedUp,true);
  assert.equal(h.state.spreadsheetId,'');
  await h.app.createFresh(choices.email);
  assert.equal(h.state.spreadsheetId,'new');
});
for (const op of ['updateRecord','deleteRecord']) test(op+' stops if row changes after initial read',async()=>{
  let reads=0,writes=0;
  const h=fakeCloud((url,opts)=>{
    if(opts.method!=='GET') {writes++;return {};}
    return {values:[['ID','UpdatedAt'],['A',++reads===1?'first':'second']]};
  });
  await assert.rejects(h.rpc[op]('Sample','ID','A',op==='updateRecord'?{_expectedUpdatedAt:'first'}:'first'),/STALE_WRITE/);
  assert.equal(writes,0);
});
test('an update waits for explicit activation when a worker is active',async()=>{
  const listeners={};
  let skips=0,installed;
  vm.runInNewContext(require('fs').readFileSync('sw.js','utf8'),{
    self:{registration:{active:{}},skipWaiting(){skips++;},addEventListener:(name,fn)=>listeners[name]=fn},
    caches:{open:async()=>({put:async()=>{}})},fetch:async()=>({ok:true,status:200})
  });
  listeners.install({waitUntil(task){installed=task;}});
  await installed;
  assert.equal(skips,0);
  listeners.message({data:{type:'SKIP_WAITING'}});
  assert.equal(skips,1);
});
test('recovery sign-in refuses to open a new workbook if the link changed',async()=>{
  const h=fakeCloud(()=>{h.state.spreadsheetId='other';return {spreadsheetId:'other',sheets:[]};});
  await assert.rejects(h.app.signIn(true),/Workbook changed/);
});

const book='existing_ledger_123456789';
const headers=vm.runInNewContext('('+source.split('const DEFAULT_HEADERS = ')[1].split(';')[0]+')');
function linkFixture({email='owner@example.invalid',bad=false,unrelated=false}={}){
  const calls=[], data={['omb_owner_'+book]:'owner@example.invalid'};
  const h=boot(data,false,async(url,opts)=>{
    calls.push([url,opts.method]);
    const body=url.includes('/userinfo')?{email,email_verified:true}:
      url.includes('/drive/v3/files')?{files:[]}:
      url.includes('values:batchGet')?{valueRanges:Object.values(headers).map(row=>({values:[bad?['Wrong']:row]}))}:
      {spreadsheetId:book,properties:{title:'Renamed'},sheets:unrelated?[]:Object.keys(headers).map((title,sheetId)=>({properties:{title,sheetId}}))};
    return {ok:true,status:200,text:async()=>JSON.stringify(body)};
  });
  Object.assign(h.state,{spreadsheetId:'',email:'',accessToken:'test',tokenExpiresAt:Date.now()+3600000});
  return {...h,calls,data};
}
test('Option 2 verifies identity before linking, remembers renamed workbook and never creates on rediscovery',async()=>{
  const h=linkFixture();
  await h.app.linkSpreadsheetById('https://docs.google.com/spreadsheets/d/'+book+'/edit#gid=5');
  assert.equal(h.app.getAuthStatus().linkMode,'existing');
  assert.equal(h.app.getAuthStatus().spreadsheetId,book);
  assert.match(h.calls[0][0],/userinfo/);
  await assert.rejects(h.app.createFresh(h.state.email),/Reconnect/);
  h.app.unlinkSpreadsheet();
  assert.equal(h.state.accessToken,'');
  Object.assign(h.state,{accessToken:'reauthorized',tokenExpiresAt:Date.now()+3600000});
  const result=await h.app.discoverBooks();
  assert.equal(result.books[0].id,book);
  assert.equal(result.books[0].title,'Renamed');
  assert(h.calls.every(([,method])=>method==='GET'));
});
test('Option 2 rejects a different email before accessing the workbook and resets login hint',async()=>{
  const h=linkFixture({email:'other@example.invalid'});
  await assert.rejects(h.app.linkSpreadsheetById(book),/original account/);
  assert.equal(h.calls.length,1);
  assert.equal(h.state.accessToken,'');
  assert.equal(h.state.email,'');
  assert.equal(h.state.spreadsheetId,'');
});
for(const flag of ['unrelated','bad'])test('Option 2 refuses '+flag+' schema without modifying the file',async()=>{
  const h=linkFixture({[flag]:true});
  await assert.rejects(h.app.linkSpreadsheetById(book),/required tab|headers/);
  assert.equal(h.state.spreadsheetId,'');
  assert(h.calls.every(([,method])=>method==='GET'));
});
test('Creation writes all header rows once and concurrent clicks cannot create duplicates',async()=>{
  let posts=0;
  const h=fakeCloud((url,opts)=>{
    if(opts.method==='POST'){
      posts++;
      const tabs=JSON.parse(opts.body).sheets;
      assert.equal(tabs.length,9);
      for(const t of tabs)assert.deepEqual(t.data[0].rowData[0].values.map(c=>c.userEnteredValue.stringValue),Array.from(headers[t.properties.title]));
      return {spreadsheetId:book,sheets:tabs};
    }
    return {files:[]};
  });
  h.state.spreadsheetId='';
  const {email}=await h.app.discoverBooks();
  const first=h.app.createFresh(email);
  await assert.rejects(h.app.createFresh(email),/in progress/);
  await first;
  assert.equal(posts,1);
  assert.equal(h.app.getAuthStatus().linkMode,'fresh');
});
test('legacy column plan moves full columns, inserts optional fields and rejects duplicates',()=>{
 const {layoutPlan}=boot();
 const meta={sheets:Object.keys(headers).map((title,sheetId)=>({properties:{title,sheetId}}))};
 const ranges=Object.values(headers).map(h=>({values:[Array.from(h)]}));
 assert.equal(layoutPlan(meta,ranges).requests.length,0);
 const row=ranges[1].values[0];
 [row[0],row[2]]=[row[2],row[0]];
 row[1]=' Account Name ';
 ranges[2].values[0].splice(headers.Liabilities.indexOf('ContractualEMI'),1);
 const plan=layoutPlan(meta,ranges);
 assert.ok(plan.requests.some(x=>x.moveDimension));
 assert.ok(plan.requests.some(x=>x.insertDimension));
 assert.match(plan.message,/Accounts/);
 row.push('AccountName');
 assert.throws(()=>layoutPlan(meta,ranges),/duplicate/);
});
test('migration changes a verified copy only and leaves it unlinked for review',async()=>{
  const email='owner@example.invalid',id='private_copy_123456789';
  const sheets=Object.keys(headers).map((title,sheetId)=>({properties:{title,sheetId}}));
  const writes=[];
  let moved=false;
  const h=fakeCloud((url,opts)=>{
    if(opts.method==='POST'){
      writes.push(url);
      if(url.endsWith('/copy?fields=id'))return {id};
      assert.ok(url.endsWith('/'+id+':batchUpdate'));
      assert.ok(JSON.parse(opts.body).requests.some(r=>r.moveDimension));
      moved=true;return {};
    }
    if(url.includes('values:batchGet')){
      const valueRanges=Object.values(headers).map(row=>({values:[Array.from(row)]}));
      if(!moved)valueRanges[0].values[0].reverse();
      return {valueRanges};
    }
    return {spreadsheetId:url.includes(id)?id:book,sheets};
  });
  h.state.spreadsheetId='';
  let info;
  await assert.rejects(h.app.linkSpreadsheetById(book),err=>{info=err.migration;return !!info});
  assert.equal(writes.length,0);
  assert.equal(info.email,email);
  assert.equal(await h.app.prepareCopy(info),id);
  assert.equal(writes.length,2);
  assert.equal(h.app.getAuthStatus().linked,false);
});

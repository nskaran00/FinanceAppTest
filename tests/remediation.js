'use strict';
// All identifiers, balances, credentials and transports in this suite are synthetic.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const crypto=require('node:crypto').webcrypto,ROOT=path.resolve(__dirname,'..');
const source=fs.readFileSync(path.join(ROOT,'sheets-api.js'),'utf8');
const testSource=fs.readFileSync(path.join(ROOT,'tests/run_tests.js'),'utf8');
const mockSource=testSource.slice(testSource.indexOf('function createMockPwaEnv('),testSource.indexOf("testAsync('323."));
const mock=Function('fs','path','vm','ROOT','__dirname','assert',mockSource+'; return createMockPwaEnv')(fs,path,vm,ROOT,__dirname,assert);
const ledger=()=>{
  const x=mock({});
  x.sheets.Accounts.push(['A','Bank','Savings',1000,true,'v1'],['B','Cash','Cash',0,true,'v1']);
  x.sheets.Config.push(['CurrencyLocale','INR|en-IN']);
  return {...x,r:x.hooks.rpc,app:x.ctx.OpenMoneybookPWA,b:x.sheets};
};
const t=(id='T',Amount=10)=>({TransactionID:id,Amount,Date:'2024-06-17',Type:'EXPENSE',Category:'Food',SourceAccount:'Bank',UpdatedAt:'v1'});
const add=(b,name,obj)=>b[name].push(b[name][0].map(k=>obj[k]??''));
const split={SplitID:'S',TotalAmount:100,YourShare:50,Date:'2024-05-01',PaidBy:'You',ParticipantsJSON:'{"You":50,"P":50}',SettlementsJSON:'[]',UpdatedAt:'v1'};
const event={id:'E',txnId:'R',person:'P',direction:'IN',amount:50,date:'2024-06-17',vault:'Bank'};
const cash={...t('R',50),Type:'RECEIVED_BACK',SourceAccount:'Friend: P',DestinationAccount:'Bank',LinkedSplitID:'S'};
test('Atomic delete + history and an independent read of the untouched row',async()=>{
 const {r,b}=ledger();add(b,'Transactions',t('A'));add(b,'Transactions',t('B'));
 await r.deleteToHistory('Transactions','TransactionID','A','v1','remove');
 await r.deleteToHistory('Transactions','TransactionID','A','v1','retry');
 assert.equal(b.Transactions[1][0],'B');assert.equal(b.Transactions.length,2);assert.equal(b.History.length,2);assert.equal(b.History[1][3],'A');
});
test('Concurrent sort at commit retains every original record and stops subsequent writes',async()=>{
 const {r,b,mockFetch}=ledger();for(const key of ['A','B','C'])add(b,'Transactions',t(key));
 let first=true;mockFetch._override=(url,o)=>{if(o.method==='POST' && first){first=false;b.Transactions=[b.Transactions[0],...b.Transactions.slice(1).reverse()];}};
 await assert.rejects(r.updateRecord('Transactions','TransactionID','A',{Amount:20,_expectedUpdatedAt:'v1'}),/RECOVERY_REQUIRED/);
 assert.deepEqual(b._OMB_Recovery_Transactions.slice(1).map(r=>r[0]).sort(),['A','B','C']);
 await assert.rejects(r.insertRecord('Transactions',t('D')),/RECOVERY_REQUIRED/);
});
test('Conflicting update cannot change ID',async()=>{
 const {r,b}=ledger();add(b,'Transactions',t());
 await assert.rejects(r.updateRecord('Transactions','TransactionID','T',{TransactionID:'B',_expectedUpdatedAt:'v1'}),/Immutable/);
 assert.equal(b.Transactions[1][0],'T');
});
test('Offline clear, close, restore and settlement undo never enter automatic replay',()=>{
 const {hooks}=ledger();
 for(const method of ['clearAllHistoryRecords','clearAllPendingRecords','archiveTransactionsBeforeYear','restoreHistoryRecord','revertSplitSettlement'])assert.throws(()=>hooks.queueOfflineOp(method,[]),/Connection required/);
 assert.equal(hooks.loadOutbox().length,0);
});
test('Close ignores stale balances, carries liabilities, verifies year contents and retries safely',async()=>{
 const {r,b}=ledger();add(b,'Transactions',t());add(b,'Transactions',t('T2',50));
 add(b,'Liabilities',{LiabilityID:'L',PrincipalAmount:400,StartDate:'2024-01-01',InterestRate:0,TenureMonths:12});
 await r.archiveTransactionsBeforeYear(2025,{Bank:990},{});
 await r.archiveTransactionsBeforeYear(2025,{Bank:990},{});
 assert.equal(b.Accounts[1][3],940);assert.equal(b.Liabilities[1][7],400);assert.equal(b.Liabilities[1][8],'2024-12-31');
 assert.equal(b.Archived_Transactions_2024.length,3);assert.equal(b.Transactions.length,1);
 await assert.rejects(r.archiveTransactionsBeforeYear(2090,{},{}),/cutoff/);
});
test('Wrong content in archive blocks trim, empty archive receives header',async()=>{
 const {r,b}=ledger();add(b,'Transactions',t());b.Archived_Transactions_2024=[b.Transactions[0]];add(b,'Archived_Transactions_2024',t('T',99));
 await assert.rejects(r.archiveTransactionsBeforeYear(2025,{},{}),/DUPLICATE_ID/);
 assert.equal(b.Transactions.length,2);
 const x=mock({Archived_Transactions_2024:[],Transactions:b.Transactions,Accounts:b.Accounts});
 await x.hooks.rpc.archiveTransactionsBeforeYear(2025,{},{});
 assert.equal(x.sheets.Archived_Transactions_2024[0][0],'TransactionID');assert.equal(x.sheets.Archived_Transactions_2024[1][0],'T');
});
test('A conflicting restore and a closed year retain the only deleted copy',async()=>{
 const {r,b}=ledger();add(b,'Transactions',t());add(b,'History',{HistoryID:'H',SourceSheet:'Transactions',RawJSON:JSON.stringify(t('T',99))});
 await assert.rejects(r.restoreHistoryRecord('H'),/DUPLICATE_ID/);
 b.Transactions.pop();b.Config.push(['LastArchiveCutoff','2025']);
 await assert.rejects(r.restoreHistoryRecord('H'),/ARCHIVE_CUTOFF/);
 assert.equal(b.History.length,2);assert.equal(b.Transactions.length,1);
});
test('Two approval requests consume only one staged ID',async()=>{
 const {r,b}=ledger();add(b,'PendingReview',{EntryID:'P',Amount:10});
 const results=await Promise.allSettled([r.approvePendingRecord('P',t('X')),r.approvePendingRecord('P',t('Y'))]);
 assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
 assert.equal(b.Transactions.length,2);assert.equal(b.PendingReview.length,1);
});
test('Business conflict retains staged record and queued change for inspection',async()=>{
 const {r,b,hooks,app}=ledger();add(b,'PendingReview',{EntryID:'P'});add(b,'Transactions',t());
 await assert.rejects(r.approvePendingRecord('P',{...t(),SourceAccount:'Cash'}),/DUPLICATE_ID/);
 assert.equal(b.PendingReview.length,2);
 await hooks.queueOfflineOp('insertRecord',['Transactions',t('T',99)]);
 const res=await app.flushOfflineQueue();assert.equal(res.failed,1);assert.equal(res.flushed,0);
 assert.equal(JSON.parse(app.exportQueuedBackup()).failedOperations[0].args[1].Amount,99);
});
test('Missing identity and other users cannot replay or inspect changes',async()=>{
 const {hooks,app}=ledger();hooks.queueOfflineOp('insertRecord',['Transactions',t()]);hooks.state.email='other@example.invalid';
 assert.equal(app.getOfflineQueueCount(),0);assert.equal((await app.flushOfflineQueue()).flushed,0);
 hooks.state.email='';assert.throws(()=>hooks.queueOfflineOp('insertRecord',['Transactions',t()]),/UNBOUND/);
});
test('Lock maintenance never creates a financial queue item',()=>{
 const {hooks}=ledger();hooks.queueOfflineOp('recordPrivacyCoverAttempt',[true]);assert.equal(hooks.loadOutbox().length,0);
});
test('Malformed journals and protected keys block writes',async()=>{
 const {r,b}=ledger();for(const k of ['LastArchiveCutoff','PendingRenameOp','ArchiveOperationState'])await assert.rejects(r.patchConfiguration({[k]:'a'}),/CONFIG_PROTECTED/);
 b.Config.push(['PendingArchiveOp','{']);await assert.rejects(r.insertBatchRecords('Transactions',[t()]),/CORRUPT/);
 assert.equal(b.Transactions.length,1);
});
test('Single and batch amount precision, including exponential notation',async()=>{
 for(const [locale,n] of [['JPY|ja-JP',1.25],['IDR|id-ID',0.1],['KWD|en-KW',0.0001],['INR|en-IN',1e-7],['USD|en-US',0]]){
  const {b,r}=ledger();b.Config[1][1]=locale;
  await assert.rejects(r.insertRecord('Transactions',t('A',n)),/Validation/);await assert.rejects(r.insertBatchRecords('Transactions',[t('B',n)]),/Validation/);
 }
});
test('Foreign manual quote and blocked formula',()=>{
 const {hooks}=ledger();const inv={Name:'Gold',Category:'Gold',Currency:'USD',PurchaseFxRate:80,Quantity:2,'Avg Price':10,'Last Close':900,SpotIsBaseCurrency:true};
 const row=hooks.prepareInvestmentRow(inv,'INR').row;
 assert.deepEqual([row['Invested Value'],row['Current Invested Value'],row['Profit/Loss']],[1600,1800,200]);
 assert.throws(()=>hooks.prepareInvestmentRow({...inv,'Last Close':'=1+1'},'INR'),/numeric/);
});
test('Split cash and event are atomic, replay safe, stale undo leaves cash',async()=>{
 const {b,r}=ledger();add(b,'Splits',split);
 for(let i=0;i<2;i++)await r.recordSplitSettlement('S',event,cash,'v1');
 assert.equal(b.Transactions.length,2);assert.equal(JSON.parse(b.Splits[1][12]).length,1);
 await assert.rejects(r.revertSplitSettlement('R',['S'],'E',{S:'v1'}),/STALE_WRITE/);
 assert.equal(b.Transactions.length,2);
});
test('Per-person excess cannot commit cash, four fils still due remains partial',async()=>{
 const {b,r}=ledger();add(b,'Splits',{...split,ParticipantsJSON:'{"P":5,"You":50,"Q":45}'});
 await assert.rejects(r.recordSplitSettlement('S',event,cash,'v1'),/participant/);
 assert.equal(b.Transactions.length,1);
 const partial=r._applySettlementToSplitObj(split,{...event,amount:49.996});assert.equal(partial.Status,'Partial');
});
test('Deleting a used account fails and rename propagates atomically',async()=>{
 const {b,r}=ledger();add(b,'Transactions',t());add(b,'PendingReview',{EntryID:'P',SourceAccount:'BANK'});
 await assert.rejects(r.deleteRecord('Accounts','AccountID','A','v1'),/linked/);
 await r.renameAccountAndReferences('A',{AccountName:'Checking',_expectedUpdatedAt:'v1'});
 assert.deepEqual([b.Accounts[1][1],b.Transactions[1][4],b.PendingReview[1][4]],['Checking','Checking','Checking']);
});
test('Reject a failed shell resource during install',async()=>{
 const events={};let job;
 vm.runInNewContext(fs.readFileSync(path.join(ROOT,'sw.js'),'utf8'),{self:{registration:{active:{}},addEventListener:(n,f)=>events[n]=f},caches:{open:async()=>({put:async()=>{}})},fetch:async url=>({ok:!url.includes('sheets-api.js')})});
 events.install({waitUntil:p=>job=p});await assert.rejects(job,/incomplete/);
});
const hostedCallback=fs.readFileSync(path.join(ROOT,'oauth-callback.html'),'utf8').split('<script>')[1].split('</script>')[0];
async function callback(state) {
 let answer;
 const c={crypto,URLSearchParams,TextEncoder,atob,btoa,document:{getElementById:()=>({style:{}})},
 location:{hash:'#'+new URLSearchParams({state,access_token:'fake-token',expires_in:'3600'}),replace:url=>answer=url},
 history:{replaceState(){}},fetch:async(u,o)=>{answer='/callback?'+o.body;return {ok:true}},setTimeout:()=>0};
 c.window=c;await vm.runInNewContext(hostedCallback,c);
 assert.ok(answer && !answer.includes('fake-token'));return answer;
}
for(const os of ['Windows','Android'])test(os+' callback, in-place upgrade, lost WebView link, expiry, wrong account and sign out',async()=>{
 let vault='',launched=0,owner='owner@example.invalid';
 const sheets=Object.keys(mock({}).sheets).map((title,i)=>({properties:{sheetId:i+1,title}}));
 const auth=url=>{launched++;assert(!url.includes('select_account'));assert(url.includes('login_hint='));};
 const boot=async (ls,native=false)=>{
 const ctx={AbortSignal,crypto,TextEncoder,TextDecoder,URL,URLSearchParams,atob,btoa,console,setTimeout:(f,m)=>setTimeout(f,Math.min(4000,m)),clearTimeout,
 location:{protocol:'https:',hostname:'localhost'},navigator:{onLine:true},
 OPENMONEYBOOK_PWA_CONFIG:{GOOGLE_CLIENT_ID:'client',OAUTH_REDIRECT_URI:'https://fixture.invalid/oauth-callback.html'},
 localStorage:{getItem:k=>ls[k]??null,setItem:(k,v)=>ls[k]=String(v),removeItem:k=>delete ls[k]},
 fetch:async url=>({ok:true,status:200,text:async()=>JSON.stringify(url.includes('userinfo')?{email:owner}:{spreadsheetId:'book',properties:{title:'Test'},sheets})})};
 ctx.window=ctx;
 if(os==='Android')ctx.Capacitor={isNativePlatform:()=>true,Plugins:{OpenMoneybookWidget:{
 sessionVault:async({value})=>{if(value!=null)vault=value;return {value:vault}},
 launchOAuthUrl:async({url})=>{auth(url);const resp=await callback(new URL(url).searchParams.get('state'));await ctx.OpenMoneybookPWA.handleNativeOAuthCallback(resp)}
 }}};
 else ctx.__TAURI_INTERNALS__={invoke:async(name,{value,authUrlBase,nonce})=>{
 if(name==='session_vault'){if(value!=null)vault=value;return vault;}
 auth(authUrlBase);return callback('win_42001_'+nonce)}};
 if(native){
    ctx.OPENMONEYBOOK_PWA_CONFIG.ANDROID_NATIVE_AUTH=true;
    ctx.OPENMONEYBOOK_PWA_CONFIG.WINDOWS_DESKTOP_CLIENT_ID='desktop';
    const f=ctx.fetch;ctx.fetch=async url=>({...await f(url),json:async()=>({email:owner,email_verified:true})});
    if(os==='Android')ctx.Capacitor.Plugins.OpenMoneybookWidget.authorizeGoogle=async opts=>{assert(!opts.interactive&&opts.wide);return {token:'renewed'}};
    else {const invoke=ctx.__TAURI_INTERNALS__.invoke;ctx.__TAURI_INTERNALS__.invoke=async(n,o)=>{
      if(n!=='renew_google')return invoke(n,o);
      assert(!o.interactive&&o.wide);return ['renewed',3600];
    }}
 }
 vm.runInNewContext(source,ctx);await ctx.OpenMoneybookPWA.ready;return ctx.OpenMoneybookPWA;
 };
 const ls={omb_pwa_sheet_id:'book',omb_pwa_user_email:owner,omb_pwa_link_mode:'existing',omb_pwa_legacy_scope:'1'};
 const migrated=await boot({...ls,omb_pwa_tok:'prior-token',omb_pwa_tok_exp:String(Date.now()+3600000)});
 assert.equal(migrated.getAuthStatus().spreadsheetId,'book');
 assert.equal(JSON.parse(vault).token,'prior-token');assert.equal(launched,0);
 vault='';
 const before=await boot(ls);await before.signIn(true);assert.equal(launched,1);
 assert.equal(JSON.parse(vault).token,'fake-token');assert(!JSON.stringify(ls).includes('fake-token'));
 for(const profile of [ls,{}]){
 const app=await boot(profile);assert.equal(app.getAuthStatus().spreadsheetId,'book');assert(app.getAuthStatus().connected);assert(app.getAuthStatus().legacySheetsScope);
 assert((await app.trySilentReconnect()).ok);assert.equal(launched,1);
 }
 vault=JSON.stringify({...JSON.parse(vault),expires:1});
 const again=await boot({});assert(!again.getAuthStatus().connected);assert.equal(again.getAuthStatus().spreadsheetId,'book');
 assert.equal((await again.trySilentReconnect()).ok,false);assert.equal(launched,1);
 owner='other@example.invalid';await assert.rejects(again.signIn(true),/original Google account/);assert(!again.getAuthStatus().connected);
 owner='owner@example.invalid';await again.signIn(true);assert(again.getAuthStatus().connected);
 const snapshot=vault;
 vault=JSON.stringify({...JSON.parse(snapshot),expires:1});
 const renewed=await boot({},true);
 owner='other@example.invalid';
 assert(!(await renewed.trySilentReconnect()).ok);
 assert(!renewed.getAuthStatus().connected);
 owner='owner@example.invalid';
 assert((await renewed.trySilentReconnect()).ok);
 assert(renewed.getAuthStatus().connected);
 assert.equal(renewed.getAuthStatus().spreadsheetId,'book');
 again.signOut();await new Promise(resolve=>setImmediate(resolve));assert(!(await boot({})).getAuthStatus().connected);
});
test('Clearing a confirmed list retains additions and checks versions and history',async()=>{
 const {r,b}=ledger();
 b.PendingReview.push(['P','2024-06-17','EXPENSE','Food','Bank','','','',20,'','Open','v1'],['LATER','2024-06-17','EXPENSE','Coffee','Bank','','','',10,'','Open','v2']);
 await assert.rejects(r.clearAllPendingRecords(),/STALE_WRITE/);
 await assert.rejects(r.clearAllPendingRecords('[{"id":"P","version":"stale"}]'),/STALE_WRITE/);
 await r.clearAllPendingRecords('[{"id":"P","version":"v1"}]');
 assert.equal(b.PendingReview.length,2);assert.equal(b.PendingReview[1][0],'LATER');
 assert.equal(b.History[1][3],'P');
 const old=b.History[1][0];
 b.History.push(['LATER','2024-09-01','Transactions','RX','Keep','{}']);
 await assert.rejects(r.clearAllHistoryRecords(),/STALE_WRITE/);
 await r.deleteHistoryRecords(JSON.stringify([old]));
 assert.equal(b.History[1][0],'LATER');assert.equal(b.History.length,2);
});

test('typed batch writer and interrupted verification preserve copies and reject changes',async()=>{
 const data={},posts=[];
 const ctx={crypto,TextEncoder,console,setTimeout,clearTimeout,localStorage:{getItem:k=>data[k]??null,setItem:(k,v)=>data[k]=v,removeItem:k=>delete data[k]}};
 let response={};
 const meta={spreadsheetId:'book',sheets:[{properties:{title:'_OMB_Revision',sheetId:9}},{properties:{title:'_OMB_Recovery_Transactions',sheetId:11}}]};
 ctx.fetch=async(url,o)=>{
   if(o.method==='POST')posts.push(JSON.parse(o.body));
   return {ok:true,status:200,text:async()=>JSON.stringify(url.includes('batchGet')?response:meta)};
 };
 vm.runInNewContext(source,ctx);
 const h=ctx.OpenMoneybookPWA.__testHooks;
 Object.assign(h.state,{email:'test@example.invalid',spreadsheetId:'book',accessToken:'mock',tokenExpiresAt:Date.now()+3600000});
 const vals=h.rowData(['=1+2',-42,false]).values.map(x=>x.userEnteredValue);
 assert.equal(vals[0].stringValue,"'=1+2");assert.equal(vals[1].numberValue,-42);assert.equal(vals[2].boolValue,false);
 const digest=await h.snapshotDigest(h.comparable('Transactions',{headers:['Amount'],rows:[[42]]}));
 const journal=JSON.stringify({book:'book',rev:9,items:[{id:11,name:'Transactions',digest}]});
 response={valueRanges:[{values:[[journal]]},{values:[['Amount'],[45]]}]};
 await assert.rejects(h.recoverVerified(meta),/RECOVERY_REQUIRED/);assert.equal(posts.length,0);
 response.valueRanges[1].values[1][0]=42;
 await h.recoverVerified(meta);
 assert.equal(posts.length,1);assert.match(posts[0].requests[0].updateSheetProperties.properties.title,/^_OMB_Preserved_/);
});

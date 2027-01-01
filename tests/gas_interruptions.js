// Instrument the Sheet shim, never production code. Persistent mutations only.
// A simulated terminated process is represented by rejecting every following write.
const fs=require('fs'),vm=require('vm'),path=require('path'),env={require,console:{log(){}},__dirname:path.resolve('tests')};
vm.runInNewContext(fs.readFileSync('tests/run_tests.js','utf8').split('const fe = createFrontendHarness();')[0],env);
function start(seed,n=Infinity,phase='before'){
 const {sandbox:g,sheets:s}=env.createBackendHarness(seed);
 g.Logger={log(){}};const ss=g.SpreadsheetApp.getActiveSpreadsheet();let stopped=false;const trace=[];
 function wrap(obj,k){return new Proxy(obj,{get(t,p){
  if(typeof t[p]!=='function')return t[p];
  return (...args)=>{
   const write=['setValues','setValue','clearContent','deleteRow','deleteRows','insertSheet','appendRow'].includes(p);
   if(write){if(stopped)throw Error('STOP');trace.push(k+'.'+p);
    if(trace.length===n&&phase==='before'){stopped=true;throw Error('STOP')}}
   const out=t[p](...args);
   if(write&&trace.length===n&&phase==='after'){stopped=true;throw Error('STOP')}
   if(p==='getSheets')return out.map(x=>wrap(x,x.getName()));
   if(out&&['insertSheet','getSheetByName','getRange','getDataRange'].includes(p))return wrap(out,typeof args[0]==='string'?args[0]:k);
   return out;
  }
 }})}
 g.SpreadsheetApp.getActiveSpreadsheet=()=>wrap(ss,'workbook');
 return {g,s,trace};
}
const tx={TransactionID:'T',Date:'2024-06-10',Amount:10,Category:'Food',Type:'EXPENSE',SourceAccount:'Bank'};
const operations={
 archive:g=>g.archiveTransactionsBeforeYear(2025,'{}','{}'),
 approve:g=>g.approvePendingRecord('P',JSON.stringify({...tx,TransactionID:'T2'})),
 rename:g=>g.renameAccountAndReferences('A',JSON.stringify({_expectedUpdatedAt:'v1',AccountName:'Main'})),
 delete:g=>g.deleteToHistory('Transactions','TransactionID','T','v1','Food')
};
const init=start().s;init.Accounts.push(['A','Bank','Bank',1000,true,'v1']);init.Transactions.push(init.Transactions[0].map(k=>({...tx,UpdatedAt:'v1'})[k]??''));init.PendingReview.push(['P','2024-03-01','EXPENSE','Food','Bank','','','',10,'','Open','v1']);
function summary(s){
 let rows=k=>(s[k]||[]).slice(1).filter(r=>r[0]);
 return {ids:rows('Transactions').map(r=>r[0]),acct:rows('Accounts').map(r=>[r[1],r[3]]),sources:rows('Transactions').map(r=>r[4]),review:rows('PendingReview').map(r=>[r[0],r[4]]),arch:rows('Archived_Transactions_2024').map(r=>r[0]),history:rows('History').map(r=>r[3]),cutoff:rows('Config').find(r=>r[0]==='LastArchiveCutoff')?.[1]||''};
}
const result=[];
for(const [op,fn] of Object.entries(operations)){
 const ok=start(structuredClone(init));try{fn(ok.g)}catch(e){console.error(op,e.message);continue}
 const final=summary(ok.s);
 for(let n=1;n<=ok.trace.length;n++)for(let phase of ['before','after']){
  let {s,g}=start(structuredClone(init),n,phase),message='';
  try{fn(g)}catch(e){message=e.message}
  let r=start(s);let resumed='';try{const tasks=JSON.parse(r.g.resumePendingOperations()).resumed;for(const task of tasks)if(task.status==="NEEDS_ARCHIVE_CALL")r.g.archiveTransactionsBeforeYear(task.cutoffYear,"","");}catch(e){resumed=e.message}
  const view=summary(r.s);let key=JSON.stringify(view),state=(key===JSON.stringify(final)?'complete':key===JSON.stringify(summary(init))?'original':'other');
  result.push({op,n,phase,write:ok.trace[n-1],message,resumed,view,state});
 }
}
const assert=require('node:assert/strict');
assert.equal(new Set(result.map(r=>r.op)).size,Object.keys(operations).length);
assert(result.length >= 58);
assert.deepEqual(result.filter(r=>r.state==='other'),[]);
console.log('Apps Script interruptions:',result.length,'original:',result.filter(r=>r.state==='original').length,'complete:',result.filter(r=>r.state==='complete').length);

// Uses only the repository's environment shims. Expected values are independent.
const FS=require('fs'),VM=require('vm'),PATH=require('path');
const bootstrap=FS.readFileSync('tests/run_tests.js','utf8').split('const fe = createFrontendHarness();')[0];
const env={require,console:{log(){}},__dirname:PATH.resolve('tests')};
VM.runInNewContext(bootstrap,env);
const f=env.createFrontendHarness(), {sandbox:g,sheets}=env.createBackendHarness(),db=f.db;
const report={zone:process.env.TZ};function attempt(fn){try{return fn()}catch(e){return e.message}}
const acct=(AccountName,InitialBalance)=>({AccountID:AccountName,AccountName,InitialBalance,IsLiquid:true});
const tx=(Amount,Type='EXPENSE',SourceAccount='Bank',DestinationAccount='',Date='2024-03-01')=>({Amount,Type,SourceAccount,DestinationAccount,Date,Category:'Food',TransactionID:'EX1'});
Object.assign(db,{Accounts:[acct('Bank',1000),acct('Card',-100)],Liabilities:[],Investments:[],Splits:[],Transactions:[]});
const sim=()=>{let a=f.getGlobalTotals();return [a.netWorth,a.totalVaults,a.liquidTotal]};
db.Transactions=[tx(200,'INCOME','','Bank'),tx(55),tx(40,'TRANSFER','Bank','Card'),tx(30,'HELP_GIVEN'),tx(12,'RECEIVED_BACK','','Bank'),tx(7,'PAID_BACK')];
report.flows={expected:[1080,1020],actual:[f.computeBalances().Bank,sim()[0]]};
db.Transactions=[tx(100,'EXPENSE','Bank','','2099-12-31')];
report.future={net:sim()[0],conservation:f.checkMoneyConservation(db,f.computeBalances())};
db.Accounts=[acct('Unassigned',1000)];db.Transactions=[tx(10,'EXPENSE','Gone')];
report.orphan={expected:990,actual:sim()[0]};
db.Accounts=[acct('Bank',1000)];db.Transactions=[];
let l={LiabilityID:'L',LiabilityName:'Loan',PrincipalAmount:100000,InterestRate:12,TenureMonths:12,StartDate:'2024-01-31',LinkedCategory:'EMI'};
const loan=(l,date,pay=[])=>{db.Liabilities=[l];db.Transactions=pay.map(([d,x])=>({...tx(x,'EXPENSE','Bank','',d),LinkedLiabilityID:'L'}));const m=f.computeLoanMetrics(l,f.parseLocalDate(date));return {emi:m.emi,ui:m.bal,paid:m.totalPaid,over:m.overpayment,server:g.computeLoanBalanceOnServer_(l,db.Transactions.map(x=>({...x,DateStr:x.Date.slice(0,10)})),[l],date,'Asia/Kolkata',2)}};
report.loans=[loan({...l,OpeningBalance:70000,AsOfDate:'2024-01-02',InterestRate:0},'2024-01-15'),loan({...l,OpeningBalance:70000,AsOfDate:'2024-01-02',InterestRate:0},'2024-01-15',[['2024-01-05',5000]]),loan(l,'2024-02-29'),loan(l,'2024-03-31',[['2024-02-29',5000]]),loan(l,'2024-03-31',[['2024-01-30',20000]]),loan({...l,InterestRate:0},'2024-12-31',[['2024-12-31T23:59',120000]]),loan({...l,InterestRate:0,OpeningBalance:70000,AsOfDate:'2024-02-29'},'2024-03-31',[['2024-02-29T14:00',5000]]),loan({...l,OpeningBalance:70000,AsOfDate:'2024-06-30'},'2023-12-31')];
db.Liabilities=[];db.Transactions=[];
report.fire=f.computeFireProjection({monthlyExp:1000,monthlySip:1000,swr:4,cagr:0,inflation:0,coastYears:20},0);
report.parsing=['1,234.56','1.234,56','1,23,456.78','1,234','0,125','1 234,56','(500)','500-'].map(s=>[s,f.safeNum(s,null)]);
report.statement=['Coffee 50.00 950.00','Store 50.00 2.00 948.00','Transfer 100 1,000.00','Card 1.234,56 8.765,44'].map(s=>[s,f.extractStatementAmount(s)]);
report.slice=f.parseCsvTextRfc4180('a,"b,b","a\nb"\n1,"unterminated');
report.shape=VM.runInContext('Object.keys(GLOBAL_CURRENCIES)',f);
report.archivePlan=(()=>{const payment={...tx(100),LinkedLiabilityID:'L'};db.Transactions=[payment];db.Liabilities=[{...l,InterestRate:0,PrincipalAmount:500}];const r=f.buildArchiveRolloverPlan(db,2025);return [r.newInitBalances,r.updatedLoans]})();
report.gasNoActive=attempt(()=>{let h=env.createBackendHarness();h.sandbox.SpreadsheetApp.getActiveSpreadsheet=()=>null;return h.sandbox.getApplicationState()});
sheets.Accounts.push(['A','Bank','Bank',1000,true,'v1']);sheets.PendingReview.push(['P','2024-03-01','EXPENSE','Food','Bank','','','',10,'','Open','v1']);
report.gasApproval=['X','Y'].map(id=>attempt(()=>JSON.parse(g.approvePendingRecord('P',JSON.stringify({...tx(10),TransactionID:id}))).ok));report.gasApprovalRows=sheets.Transactions.slice(1).map(t=>t[0]);
report.gasCases=[tx(0),tx(0.001),tx(1e-7),tx(1,'HELP_GIVEN',''),tx(1,'PAID_BACK',''),tx(1,'RECEIVED_BACK','',''),tx(1,'EXPENSE','Bank','','2024-02-30')].map(t=>[t.Type,t.Amount,attempt(()=>{g.validateSheetRow_('Transactions',t,false);return 'accepted'})]);
report.rollover=attempt(()=>{let h=env.createBackendHarness();h.sheets.Accounts.push(['A','Bank','Bank',1000,true,'v1']);h.sandbox.insertRecord('Transactions',JSON.stringify(tx(10)));h.sandbox.archiveTransactionsBeforeYear(2025,'{"Bank":1000}','{}');return h.sheets.Accounts[1][3]});
let seed=147;function rng(n){seed=(Math.imul(1664525,seed)+1013904223)>>>0;return seed%n}
report.properties=[];
for(const [code,scale] of [['JPY',1],['USD',100],['KWD',1000]]){
 f.configMap.CurrencyLocale=code+'|en-US';
 let A=1000*scale,B=0,rows=[],equal=0,pct=0,ledger=0;
 for(let i=0;i<1000;i++){
   const n=1+rng(100000),amt=n/scale;const people=['A','B','C'];
   if(Object.values(f.allocateMinorUnitsEqual(amt,people,code,String(i))).reduce((a,b)=>a+Math.round(b*scale),0)===n)equal++;
   if(Object.values(f.allocateMinorUnitsPercent(amt,[['A',20],['B',30],['C',50]],code)).reduce((a,b)=>a+Math.round(b*scale),0)===n)pct++;
   let type=['INCOME','EXPENSE','TRANSFER','HELP_GIVEN','PAID_BACK','RECEIVED_BACK'][rng(6)];
   if(['INCOME','RECEIVED_BACK'].includes(type)){A+=n;rows.push(tx(amt,type,'','Bank'))}
   else {A-=n;if(type==='TRANSFER')B+=n;rows.push(tx(amt,type,'Bank',type==='TRANSFER'?'Other':''))}
   if(i%50===49){db.Accounts=[acct('Bank',1000),acct('Other',0)];db.Transactions=rows;let z=f.computeBalances();if(Math.round(z.Bank*scale)===A&&Math.round(z.Other*scale)===B)ledger++}
 }
 report.properties.push({code,equal,pct,ledger});
}
if(process.argv.includes('--bench')){
 f.configMap.CurrencyLocale='USD|en-US';db.Liabilities=[];db.Accounts=[acct('Bank',2000000)];db.Investments=[];db.Splits=[];
 const res=[];
 for(const n of [1000,10000,50000,100000]){
  db.Transactions=Array.from({length:n},(_,i)=>({...tx(10),TransactionID:'T-'+i,Notes:'Grocery sample',PaymentMode:'Card',Tags:'home',LinkedSplitID:'',LinkedLiabilityID:'',UpdatedAt:'2024-03-01T10:00:00Z'}));
  const payload=Buffer.byteLength(JSON.stringify(db.Transactions.map(t=>Object.values(t))));
  global.gc();let mb=process.memoryUsage().heapUsed/1048576;
  const time=fn=>{let a=[];for(let r=0;r<3;r++){let start=performance.now();fn();a.push(Math.round((performance.now()-start)*100)/100)}return a.sort((a,b)=>a-b)[1]};
  const totals=time(()=>f.getGlobalTotals()),balances=time(()=>f.computeBalances()),plan=time(()=>f.buildArchiveRolloverPlan(db,2025)),stringify=time(()=>JSON.stringify(db));
  res.push({n,payload,heapMiB:+mb.toFixed(2),balances,totals,plan,stringify,net:f.getGlobalTotals().netWorth});
 }
 console.log(JSON.stringify(res,null,2));
}else {
 const assert=require('node:assert/strict');
 for(const row of report.properties)assert.deepEqual([row.equal,row.pct,row.ledger],[1000,1000,20]);
 assert.equal(report.orphan.actual,report.orphan.expected);
 assert.deepEqual(report.flows.actual,report.flows.expected);
 assert.equal(report.future.conservation.ok,true);
 assert.equal(report.future.net,900);
 assert.equal(f.safeNum('0,125'),0.125);
 for(const line of report.statement)assert.equal(line[1],null);
 const negative=f.computeFireProjection({monthlyExp:1000,monthlySip:0,swr:4,cagr:0,inflation:5,coastYears:20},0);
 assert.equal(negative.coastCorpus,795989.31);
 VM.runInContext('viewState.year=2024;viewState.month=2',f);
 Object.assign(db,{Transactions:[{...tx(1000),LinkedSplitID:'S'},{...tx(600,'RECEIVED_BACK','Friend: P','Bank'),LinkedSplitID:'S',TransactionID:'R'}],
   Splits:[{SplitID:'S',LinkedTxnID:'EX1',YourShare:400}]});
 const movement=f.getGlobalTotals();
 assert.deepEqual([movement.splitPaid,movement.ownSplitCost,movement.recovered,movement.netCashFlow],[1000,400,600,-400]);
 for(const key of ['ui','server'])assert.deepEqual(report.loans.map(r=>r[key]),[70000,65000,100952.55,96929.90,101980.82,0,70000,0]);
 assert.equal(report.loans[5].over,20000);
 assert.deepEqual(Array.from(report.gasApprovalRows),['X']);
 console.log('PASS cross-engine loans, transfer flows, overpayment, future entries, orphan account and single approval',report.zone||'local');
}

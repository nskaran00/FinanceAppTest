from pathlib import Path
import os,http.server,functools,threading
from playwright.sync_api import sync_playwright
class Handler(http.server.SimpleHTTPRequestHandler):
 def log_message(self,*args):pass
srv=http.server.ThreadingHTTPServer(('127.0.0.1',0),functools.partial(Handler,directory='_site'))
threading.Thread(target=srv.serve_forever,daemon=True).start()
url=f'http://127.0.0.1:{srv.server_port}/'
with sync_playwright() as pw:
 b=pw.chromium.launch(executable_path=os.getenv('CHROME'),args=['--no-sandbox','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'])
 ctx=b.new_context()
 ctx.route('**/*',lambda r:r.continue_() if r.request.url.startswith(url) else r.abort())
 errors=[]
 ctx.on('page',lambda page:page.on('pageerror',lambda err:errors.append(str(err))))
 p=ctx.new_page()
 p.set_default_timeout(5000)
 def check(name,actual,expected):
    assert actual==expected,(name,actual,expected)
    print('PASS',name)
 p.on('pageerror',lambda e:print('page error',e))
 p.goto(url);p.wait_for_timeout(900)
 check('pagination, filtered export and budget',p.evaluate("""()=>{
   const orig=db.Transactions,view={...viewState};
   try{
    viewState.year=2027;viewState.month=0;viewState.txnView='all';
    db.Transactions=Array.from({length:405},(_,i)=>({TransactionID:'r'+i,Date:'2027-01-17T12:00',Type:i===404?'INCOME':'EXPENSE',Category:'Test',Amount:i+1,Tags:'Travel, Family'}));
    renderTxnTable();const count=el('txnBody').children.length,full=ledgerReport().length;
    filterTable('txnTable','>400');const selected=ledgerReport().length;
    viewState.txnView='budgets';filterTable('txnTable','');
    const budget=ledgerReport().length;
    setVal('tagTerm','Family, Travel');setVal('tagMatch','all');
    const tagged=ledgerReport().length;
    setVal('tagMatch','exclude');const excluded=ledgerReport().length;
    setVal('tagTerm','');setVal('tagMatch','any');
    return [count,full,selected,budget,tagged,excluded];
   }finally{db.Transactions=orig;Object.assign(viewState,view);setVal('txnSearch','')}
 }"""),[200,405,5,404,404,0])
 check('multi tag create, duplicate and remove',p.evaluate("""()=>{
    setVal('tTags','');setVal('tagQuery','Roadtrip, Family, roadtrip');addInlineTag();
    const v=val('tTags');el('chosenTags').querySelector('button').click();
    return [v,val('tTags')];
 }"""),['Roadtrip, Family','Family'])
 check('frequency boundaries',p.evaluate("""()=>{
    const b={frequency:'quarterly',first:'2026-11',end:'2027-02'};
    return [billDue(b,2026,10),billDue(b,2027,0),billDue(b,2027,1),billDue(b,2027,4),billDue({...b,paused:true},2027,1),billDue({frequency:'yearly'},2027,1)];
 }"""),[True,False,True,False,False,False])
 check('PIN save locks immediately',p.evaluate("""async()=>{
   setVal('cfgNewPassphrase','1246');await saveNewPassphrase();return isAppLocked;
 }"""),True)
 ctx.set_offline(True)
 check('local PIN works offline',p.evaluate("""async()=>{
   setVal('lockInputPin','1246');await verifyUnlockPin();return isAppLocked;
 }"""),False)
 ctx.set_offline(False)
 p.evaluate("()=>{localStorage.clear();sessionStorage.clear()}")
 p.reload();p.wait_for_timeout(900)
 check('Retired names reusable, active duplicates rejected',p.evaluate("""()=>{
   configMap.RecurringBills=[{id:'old',name:'Netflix',retired:true}]; editBillIndex=null;
   setVal('bName','Netflix');setVal('bFirst','2027-01');setVal('bDay',5);setVal('bAmount','200');setVal('bFreq','monthly');
   saveRecurringBillRecord(); editBillIndex=null;
   setVal('bName',' NETFLIX ');setVal('bFirst','2027-01');setVal('bAmount','200');saveRecurringBillRecord();
   const bills=configMap.RecurringBills;
   return bills.length===2 && bills[0].id==='old' && bills[0].retired && !!bills[1].id && bills[1].id!=='old';
 }"""),True)
 p.evaluate("()=>{localStorage.clear();sessionStorage.clear()}")
 p.reload();p.wait_for_timeout(900)
 p.keyboard.press('a')
 check('About shortcut',p.evaluate("el('tab-about').classList.contains('active')"),True)
 for width in (390,1280):
    p.set_viewport_size({'width':width,'height':844})
    if width==390:
        check('compact status and lock',p.evaluate("""()=>['envModeBadge','instantLock','syncBtn','uiBrandTitle','appVersionBadge'].map(k=>el(k).getBoundingClientRect().width>0)"""),[True,True,True,False,False])
    p.evaluate("()=>{switchTab('review');addBlankStagingEntry()}")
    card=p.locator('#reviewTabCardsContainer .staging-card').first
    check('enhanced draft '+str(width),card.locator('.omb-select-trigger').count(),5)
    card.locator('.omb-select-trigger').first.click()
    p.locator('.omb-dd-opt').filter(has_text='Income').first.click()
    check('draft change '+str(width),p.evaluate('db.PendingReview[0].Type'),'INCOME')
    p.evaluate("()=>{db.PendingReview[0].Tags='Voice-Capture';renderStagingQueue()}")
    card.locator('.omb-picker-trigger').first.click()
    check('voice draft date '+str(width),p.locator('.omb-popover').count(),1)
    p.evaluate("window.ombCloseActivePopover()")
 check('recurring payments isolated',p.evaluate("""()=>{
   const bill={name:'Example',id:'bill-1',amount:200,category:'Bills',dayOfMonth:8};
   configMap.RecurringBills=[bill];quickPayBill(0);
   const id=el('txnModal').dataset.payment,date=val('tDate');
   closeModal('txnModal');if(!id||!date||el('txnModal').dataset.payment)return false;
   const row={Date:date,Amount:200,Category:'Bills',Type:'EXPENSE',TransactionID:id,UpdatedAt:'ok'};
   db.Transactions=[row,{...row,TransactionID:'T-1',Category:'Groceries'}];
   viewState.txnView='recurring';renderTxnTable();
   const pass=el('recordsGridHeading').textContent==='Confirmed Recurring Payments'&&el('txnTable').innerText.indexOf('Groceries')<0&&confirmedPayments(db.Transactions).length===1;
   const app=OpenMoneybookPWA,fn=app.isRecordQueued;
   app.isRecordQueued=k=>k===id;
   const held=confirmedPayments(db.Transactions).length===0;app.isRecordQueued=fn;
   return pass&&held;
 }"""),True)
 check('reject ambiguous balances',p.evaluate("""()=>{
   const item={TransactionID:'same',Amount:10};
   return [[item,item],[{...item,Amount:'error'}],[{...item,TransactionID:''}]].every(Transactions=>{
     try{verifiedSnapshot({Transactions});return false}catch(err){return err.message.includes('Transactions')}
   })
 }"""),True)
 check('retry without overlapping sends',p.evaluate("""async()=>{
   const old=window.OpenMoneybookPWA;let calls=0;
   window.OpenMoneybookPWA={getAuthStatus:()=>({linked:true,connected:true,spreadsheetId:'pending'}),getOfflineQueueCount:()=>1,flushOfflineQueue:async()=>{calls++;return {remaining:1}}};
   try{await Promise.all([checkPendingSync(),checkPendingSync()]);await checkPendingSync();return calls;}
   finally{window.OpenMoneybookPWA=old}
 }"""),1)
 p.evaluate("()=>{configMap.AuthEnabled='true';configMap.AuthPassphraseHash='pbkdf2$test';document.activeElement.blur()}")
 p.keyboard.press('l')
 check('lock shortcut',p.evaluate('isAppLocked'),True)
 p.evaluate('()=>{localStorage.clear();sessionStorage.clear()}')
 p.reload();p.wait_for_timeout(900)
 for width in (390,1280):
    p.set_viewport_size({'width':width,'height':844})
    p.evaluate("""()=>{
      configMap.SplitGroups=[{name:'Roommates',members:['You','Alex','Sam <test>']}];
      switchTab('settings');el('settingsSearch').value='PIN';filterSettingsCards('PIN');
      switchTab('splits');document.querySelector('[onclick="openGroupSettings()"]').click();
    }""")
    p.wait_for_timeout(250)
    check('group shortcut '+str(width),p.evaluate("""()=>[el('settingsSearch').value,document.querySelector('[data-settings-tab="lists"]').getAttribute('aria-selected'),el('groupSettingsCard').offsetHeight>0,el('groupSettingsCard').style.outline.length>0,el('chipGroupsContainer').textContent.includes('You, Alex, Sam <test>')]"""),['','true',True,True,True])
 check('platform update selection',p.evaluate("""async()=>{
    const prev=window.fetch,output=[],original=installationInfo;
    const tag='v1.51.2';
    const assets=['Android.apk','Windows-Setup.exe','Windows.msi','Source.zip'].map(s=>{
      const name='OpenMoneybook-'+tag+'-'+s;
      return {name,size:500,state:'uploaded',browser_download_url:releaseHome+'/download/'+tag+'/'+name};
    });
    window.fetch=async()=>({ok:true,json:async()=>({tag_name:tag,assets})});
    for(const mode of ['Windows EXE','Windows MSI','Android','Apps Script','Installed PWA','Web']){
      installationInfo=async()=>[mode,DEFAULT_APP_VERSION];
      await checkPublishedRelease(true);
      output.push(el('downloadBuild').style.display==='none'?el('refreshWeb').style.display:el('downloadBuild').href.split('-').slice(2).join('-'));
    }
    window.fetch=async()=>({ok:false});await checkPublishedRelease(true);
    output.push(el('updateStatus').textContent.includes('Unable'));
    window.fetch=prev;installationInfo=original;
    return output;
 }"""),['Windows-Setup.exe','Windows.msi','Android.apk','Source.zip','inline-flex','inline-flex',True])
 p.reload();p.wait_for_timeout(900)
 for width in (390,1280):
    p.set_viewport_size({'width':width,'height':844})
    p.evaluate('document.querySelector("#accentPickerBtn").click()')
    head=p.locator('#accentPickerModal .modal-header')
    rect=head.bounding_box()
    x,y=rect['x']+25,rect['y']+12
    p.mouse.move(x,y);p.mouse.down();p.mouse.move(x,y+35,steps=5);p.mouse.up()
    check('draggable picker '+str(width),head.bounding_box()['y']>rect['y']+20,True)
    p.locator('#accentPickerModal .modal-peek-btn').click()
    check('peek toggles',p.locator('#accentPickerModal.modal-peek').count(),0)
    p.locator('#cpHexInput').fill('#475AE6')
    p.locator('#cpApplyBtn').click()
    check('apply picker',p.locator('#cfgColor').input_value().lower(),'#475ae6')
    p.evaluate('document.querySelector("#accentPickerBtn").click()')
    p.locator('#cpHueBar').click()
    p.keyboard.press('Escape')
    check('cancel preview',p.evaluate("document.documentElement.style.getPropertyValue('--brand-accent').toLowerCase()"),'#475ae6')
 check('both link modes and native open',p.evaluate("""async()=>{
   const app=window.OpenMoneybookPWA, original=app.getAuthStatus, out=[];
   const url='https://docs.google.com/spreadsheets/d/testBook123456789/edit';
   for (const mode of ['fresh','existing']){
     app.getAuthStatus=()=>({spreadsheetId:'testBook123456789',spreadsheetUrl:url,linkMode:mode,connected:true});
     refreshPwaSettingsUi();
     out.push(el('btnPwaSignIn').disabled===(mode==='existing')&&el('btnPwaReconnectBar').style.display!=='none'&&['btnPwaLinkExisting','pwaExistingSheetInput'].every(id=>document.getElementById(id).disabled));
     if(mode==='fresh')window.__TAURI_INTERNALS__={invoke:async (fn,o)=>out.push(fn==='open_moneybook_page'&&o.url===url)};
     else window.Capacitor={Plugins:{OpenMoneybookWidget:{openExternalUrl:async o=>out.push(o.url===url)}}};
     document.getElementById('btnPwaOpenSheet').click();
     delete window.__TAURI_INTERNALS__;delete window.Capacitor;
   }
   app.getAuthStatus=original;refreshPwaSettingsUi();
   out.push(!document.getElementById('pwaExistingSheetInput').disabled&&document.getElementById('pwaExistingSheetInput').value==='');
   return out;
 }"""),[True]*5)
 check('before reload',p.evaluate("""()=>{db.Transactions=[{TransactionID:'OLD',Date:'2024-03-01',Type:'EXPENSE',Category:'Food',Amount:100,SourceAccount:'Bank'}];db.Accounts=[{AccountID:'A',AccountName:'Bank',InitialBalance:1000}];db.Liabilities=[];db.Splits=[];db.Investments=[];db._sysInfo={archivedYears:[]};window.customConfirm=(m,f)=>f();let e=document.getElementById('archiveCutoffYear');e.innerHTML='<option value="2025">2025</option>';e.value='2025';runAnnualArchive();return [db.Transactions.length,db.Accounts[0].InitialBalance,db._sysInfo.archivedYears,db._sandboxArchives?.[2024]?.length,JSON.parse(localStorage.FINANCE_FREEDOM_SANDBOX_DB_V12)._sandboxArchives?.[2024]?.length]}"""),[0,900,[2024],1,1])
 p.reload();p.wait_for_timeout(800)
 check('reloaded',p.evaluate("""()=>[db.Transactions.length,db.Accounts[0].InitialBalance,db._sysInfo.archivedYears,getTransactionsForYearView(2024).length,JSON.parse(localStorage.FINANCE_FREEDOM_SANDBOX_DB_V12)._sandboxArchives?.[2024]?.length]"""),[0,900,[2024],1,1])
 check('after next save',p.evaluate("""()=>{db.Accounts[0].AccountName='Checking';saveLocalSandboxState();return JSON.parse(localStorage.FINANCE_FREEDOM_SANDBOX_DB_V12)._sandboxArchives?.[2024]?.length||0}"""),1)
 check('quota failure',p.evaluate("""()=>{const old=Storage.prototype.setItem;Storage.prototype.setItem=()=>{throw Error('QuotaExceededError')};db.Accounts[0].InitialBalance=999;let threw=false;try{saveLocalSandboxState()}catch{threw=true}Storage.prototype.setItem=old;return [threw,db.Accounts[0].InitialBalance,JSON.parse(localStorage.FINANCE_FREEDOM_SANDBOX_DB_V12).Accounts[0].InitialBalance]}"""),[True,900,900])
 with p.expect_download() as full:
    p.evaluate("()=>exportLedgerJson()")
 backup=full.value.path().read_text()
 check('restore full snapshot with archived records',p.evaluate("""async raw=>{
   window.customConfirm=(message,doRestore)=>doRestore(); db.Accounts[0].InitialBalance=888;
   await restoreLedgerJson(new File([raw],'saved.json'));
   const broken=JSON.parse(raw);delete broken.archives['2024'];
   db.Accounts[0].InitialBalance=777;
   await restoreLedgerJson(new File([JSON.stringify(broken)],'broken.json'));
   const protectedValue=db.Accounts[0].InitialBalance;
   await restoreLedgerJson(new File([raw],'saved.json'));
   return [protectedValue,db.Accounts[0].InitialBalance,getTransactionsForYearView(2024).length];
 }""",backup),[777,900,1])
 check('hydrated journal' ,p.evaluate("""()=>{db=hydrateApplicationPayload({...db,_sysInfo:{pendingArchiveOp:{status:'IN_PROGRESS',cutoffYear:2025}}});syncIncompleteArchiveBanner();return [db._sysInfo.pendingArchiveOp.cutoffYear,typeof window._sysInfo,getComputedStyle(document.getElementById('incompleteArchiveBanner')).display,typeof syncWithCloud]}"""),[2025,'undefined','flex','undefined'])
 check('widget lock stub' ,p.evaluate("""()=>{let calls=[];window.Capacitor={Plugins:{OpenMoneybookWidget:{updateSummary:x=>calls.push(x.privacyLocked)}}};configMap.AuthEnabled='true';configMap.AuthPassphraseHash='pbkdf2$stub';syncAndroidWidgetSummary();lockAppNow(false);return [isAppLocked,calls]}"""),[True,[False,True]])
 check('restore evicted script from verified network copy',p.evaluate("""async()=>{
   await navigator.serviceWorker.ready;
   const key=(await caches.keys()).find(k=>k.startsWith('openmoneybook-shell-'));
   const c=await caches.open(key);
   if(!await c.delete('./sheets-api.js'))return false;
   const response=await fetch('./sheets-api.js');
   return response.ok&&!!(await c.match('./sheets-api.js'));
 }"""),True)
 index_len=(p.evaluate("""async()=> (await (await caches.match('./index.html')).text()).length"""))
 p.goto(url+'oauth-callback.html');p.wait_for_timeout(400)
 assert index_len==(p.evaluate("""async()=> (await (await caches.match('./index.html')).text()).length"""))
 ctx.set_offline(True);p.goto(url);p.wait_for_timeout(600)
 assert 'OpenMoneybook' in p.title()
 print('PASS cached shell survives callback and offline restart')
 ctx.set_offline(False)
 ctx=b.new_context()
 ctx.route('**/*',lambda r:r.continue_() if r.request.url.startswith(url) else r.abort())
 ctx.on('page',lambda page:page.on('pageerror',lambda err:errors.append(str(err))))
 p=ctx.new_page()
 p.set_default_timeout(6000)
 p.add_init_script("""(()=>{
   if(location.hostname!=='127.0.0.1')return;
   localStorage.clear();localStorage.omb_pwa_sheet_id='book';localStorage.omb_pwa_user_email='owner@example.invalid';
   localStorage.omb_queue_v3=JSON.stringify({pending:[{method:'insertRecord',qid:'q1',spreadsheetId:'book',accountEmail:'owner@example.invalid',args:['Transactions',JSON.stringify({TransactionID:'T',Amount:42,Notes:'Coffee'})],recordIds:['T'],queuedAt:'2026-01-02'}],failed:[]});
   Object.defineProperty(navigator,'onLine',{get:()=>false,configurable:true});
 })()""")
 p.goto(url)
 def wait_check(expr):
    for _ in range(60):
        if p.evaluate('()=>'+expr):return
        p.wait_for_timeout(80)
    raise AssertionError((expr,p.locator('body').inner_text()[:300],errors))
 wait_check("window.__ombPwaScriptsLoaded && OpenMoneybookPWA.getOfflineQueueCount()===1")
 assert p.locator('#sheetUnavailable').is_visible()
 p.locator('#ombOfflineBanner').get_by_text('View changes',exact=True).click()
 p.locator('#queueItems summary').click()
 content=p.locator('#queueItems').inner_text()
 for word in ('Transactions','Coffee','42','2026-01-02'): assert word in content,content
 p.locator('#queueInspector').get_by_text('Sync now',exact=True).click()
 wait_check("document.getElementById('queueInspectorStatus').textContent.includes('Offline')")
 with p.expect_download() as saved:
    p.locator('#queueInspector').get_by_text('Backup (.json)',exact=True).click()
 import json
 raw=json.loads(saved.value.path().read_text())
 assert json.loads(raw['queuedOperations'][0]['args'][1])['Amount']==42
 print('PASS no false balances, visible queued change, offline sync feedback and real JSON download')
 p.evaluate("""async()=>{
  closeModal('queueInspector');
  Object.defineProperty(navigator,'onLine',{get:()=>true});
  const hash=await derivePbkdf2Hash('1234',generateRandomSaltHex());
  const status={connected:false,linked:true,email:'owner@example.invalid',spreadsheetId:'book'};
  const fresh={Config:[{SettingKey:'AuthEnabled',SettingValue:'true'},{SettingKey:'AuthPassphraseHash',SettingValue:hash}],_sysInfo:{dbUrl:'https://docs.google.com/spreadsheets/d/book/edit',userEmail:status.email}};
  window.OpenMoneybookPWA.getAuthStatus=()=>status;
  window.OpenMoneybookPWA.signIn=async()=>{status.connected=true;return status};
  const runner={__isPwaBridge:true,withSuccessHandler(f){this.done=f;return this},withFailureHandler(){return this},getApplicationState(){this.done(JSON.stringify(fresh))}};
  window.google.script.run=runner;
  isAppLocked=true;document.documentElement.classList.add('omb-boot-locked');setupRecovery();
 }""")
 p.locator('#lockReconnect').click()
 wait_check("document.getElementById('lockConnectionStatus').textContent.includes('Connected.')")
 assert p.locator('#appLockScreen').is_visible()
 assert not p.locator('#queueInspector').is_visible()
 check('reconnect retains lock until PIN',p.evaluate("""async()=>{const was=isAppLocked;el('lockInputPin').value='1234';await verifyUnlockPin();return [was,isAppLocked,OpenMoneybookPWA.getOfflineQueueCount()]}"""),[True,False,1])
 assert not errors,errors
 b.close()
srv.shutdown()

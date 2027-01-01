# Run in project root with built _site, CHROME, AXE env. No external connections needed.
from playwright.sync_api import sync_playwright
import threading,http.server,functools,os,json,sys
from pathlib import Path
class Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self,*a): pass
srv=http.server.ThreadingHTTPServer(('127.0.0.1',0),functools.partial(Handler,directory='_site'))
threading.Thread(target=srv.serve_forever,daemon=True).start()
url=f'http://127.0.0.1:{srv.server_port}/'
with sync_playwright() as pw:
 b=pw.chromium.launch(executable_path=os.getenv('CHROME'),args=['--no-sandbox','--disable-dev-shm-usage','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'])
 ctx=b.new_context(viewport={'width':1440,'height':900},timezone_id='Asia/Kolkata',reduced_motion='reduce')
 ctx.route('**/*',lambda route:route.continue_() if route.request.url.startswith(url) else route.abort())
 p=ctx.new_page();errs=[];p.on('pageerror',lambda e:errs.append(str(e)))
 p.goto(url);p.wait_for_timeout(1500)
 p.evaluate('''()=>{document.querySelectorAll('.modal-backdrop').forEach(m=>m.style.display='none');}''')
 p.evaluate(Path(os.environ['AXE']).read_text())
 tabs=p.eval_on_selector_all('.nav-item[data-tab]','els=>els.map(e=>e.dataset.tab)')
 for w,h in [(1440,900),(390,844),(320,568)]:
  p.set_viewport_size(dict(width=w,height=h))
  for tab in tabs:
   p.evaluate('tab=>switchTab(tab)',tab);p.wait_for_timeout(140)
   row=p.evaluate('''()=>({width:document.documentElement.scrollWidth,buttonsUnder24:[...document.querySelectorAll("button,[role=button]")].filter(x=>x.offsetWidth&&x.offsetHeight&&(x.offsetWidth<24||x.offsetHeight<24)).length,active:document.querySelector('.nav-item.active')?.dataset.tab})''')
   if w==1440 or w==390:
    row['axe']=p.evaluate('''async()=> (await axe.run(document,{runOnly:{type:"tag",values:["wcag2a","wcag2aa","wcag21a","wcag21aa","wcag22aa"]}})).violations.map(v=>[v.id,v.nodes.length,v.nodes.map(n=>[n.target,n.html.slice(0,140)])])''')
    assert not row['axe'], (w,tab,row['axe'])
   assert row['width']<=w and row['active']==tab,(w,tab,row)
   print(w,tab,'pass')
 assert not errs,errs
 assert len(tabs)>=11
 b.close()
srv.shutdown()

#!/bin/bash
set -euo pipefail
dir=$(realpath "$1")
home=$(mktemp -d)
trap 'if [[ -n "${pid:-}" ]]; then kill "$pid" 2>/dev/null || true;fi;rm -rf "$home"' EXIT
dpkg-deb -x "$dir/"*.deb "$home/deb"
mkdir "$home/arch"
tar --zstd -xf "$dir/"*.pkg.tar.zst -C "$home/arch"
diff -r -x package "$home/deb/usr" "$home/arch/usr"
HOME="$home" sh "$dir/"*.run
echo stale > "$home/.local/share/openmoneybook/web/index.html"
HOME="$home" sh "$dir/"*.run
diff -r -x package "$home/deb/usr/share/openmoneybook" "$home/.local/share/openmoneybook"
if compgen -G "$dir/*.rpm" >/dev/null; then
    mkdir "$home/rpm"
    (cd "$home/rpm"; rpm2cpio "$dir/"*.rpm | cpio -idm --quiet)
    diff -r "$home/deb/usr/share/openmoneybook/web" "$home/rpm/usr/share/openmoneybook/web"
    grep -qx RPM "$home/rpm/usr/share/openmoneybook/package"
fi
HOME="$home" "$home/.local/bin/openmoneybook" --serve &
pid=$!
sleep 1
kill -0 "$pid"
python3 - <<'PY'
import http.client
conn=http.client.HTTPConnection("127.0.0.1",47851)
conn.request('GET','/',headers={'Host':'bad-host.invalid'})
assert conn.getresponse().status==403
from playwright.sync_api import sync_playwright
import os
with sync_playwright() as pw:
 b=pw.chromium.launch(executable_path=os.getenv("CHROME"),args=['--no-sandbox'])
 page=b.new_page()
 errors=[]
 page.on("pageerror",lambda e:errors.append(str(e)))
 page.route("**/*",lambda r:r.continue_() if r.request.url.startswith('http://127.0.0.1:47851/') else r.abort())
 page.goto("http://127.0.0.1:47851/")
 page.wait_for_function("window.__ombPwaScriptsLoaded",timeout=10000)
 info=page.evaluate("installationInfo()")
 assert info[0]=='Linux RUN',info
 assert page.evaluate('navigator.serviceWorker.getRegistrations().then(r=>r.length)')==0
 print(info)
 page.evaluate("switchTab('about')")
 assert page.locator("#tab-about").is_visible()
 assert not errors,errors
 b.close()
PY

#!/usr/bin/env python3
"""
OpenMoneybook — Reproducible Headless Chromium Smoke Test
Run with: python3 tests/browser_smoke.py
Requires: selenium + Chrome/Chromium installed locally.
"""
import os, re, time, json
import threading
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from selenium.webdriver.support.ui import WebDriverWait
from selenium import webdriver
from selenium.webdriver.chrome.options import Options
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
with open(os.path.join(ROOT, "Index.html"), "r", encoding="utf-8") as f:
    raw_html = f.read()

expected_version = re.search(r'const APP_VERSION = "([0-9.]+)"', open(os.path.join(ROOT, "Code.gs")).read()).group(1)

offline_html = re.sub(r'<link[^>]+href=["\']https?://[^"\']+["\'][^>]*>', '', raw_html)
offline_html = re.sub(r'<script[^>]+src=["\']https?://[^"\']+["\'][^>]*>\s*</script>', '', offline_html)

opts = Options()
if os.environ.get("CHROME"):
    opts.binary_location = os.environ["CHROME"]
opts.add_argument("--headless=new")
opts.add_argument("--no-sandbox")
opts.add_argument("--disable-dev-shm-usage")
opts.add_argument("--disable-gpu")
opts.add_argument("--window-size=1440,900")

# Serve the offline fixture and real PWA assets from the same origin.
# Restrict the loopback server to the test resources, never the whole checkout.
class SmokeOrigin(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        path = self.path.partition("?")[0]
        if path in ("/", "/index.html"):
            data = offline_html.encode("utf-8")
            mime = "text/html; charset=utf-8"
        elif path == "/favicon.ico":
            self.send_response(204)
            self.end_headers()
            return
        elif path in assets:
            data = assets[path].read_bytes()
            mime = {".js": "text/javascript", ".json": "application/manifest+json",
                    ".png": "image/png", ".html": "text/html"}[assets[path].suffix]
        else:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


assets = {"/" + name: Path(ROOT, name) for name in
          ("manifest.json", "pwa-config.js", "sheets-api.js", "sw.js", "oauth-callback.html")}
assets.update({"/icons/" + icon.name: icon for icon in Path(ROOT, "icons").glob("*.png")})
server = ThreadingHTTPServer(("127.0.0.1", 0), SmokeOrigin)
threading.Thread(target=server.serve_forever, daemon=True).start()
driver = webdriver.Chrome(options=opts)
try:
    # Install the synthetic release response before the first script runs.
    driver.execute_cdp_cmd("Page.addScriptToEvaluateOnNewDocument", {"source": """
      (() => {
        const original = window.fetch.bind(window);
        window.fetch = (url, opts) => url === 'https://api.github.com/repos/nskaran00/FinanceAppTest/releases/latest'
          ? Promise.resolve({ok:true,json:async()=>({tag_name:'v99.10'})}) : original(url, opts);
      })();
    """})
    base_url = f"http://127.0.0.1:{server.server_port}/"
    driver.get(base_url)
    wait = WebDriverWait(driver, 15)
    wait.until(lambda d: d.execute_script("return window.__ombPwaScriptsLoaded && window.__ombInitialSyncDone"))
    manifest = driver.find_element(By.CSS_SELECTOR, 'link[rel="manifest"]').get_attribute("href")
    assert manifest == base_url + "manifest.json", manifest
    loaded = driver.execute_async_script("""
      const done = arguments[arguments.length - 1];
      fetch(arguments[0]).then(async r => done(r.ok ? await r.json() : null)).catch(() => done(null));
    """, manifest)
    assert loaded == json.loads(assets["/manifest.json"].read_text(encoding="utf-8")), loaded
    print("MANIFEST SMOKE: same-origin HTTP and manifest content verified")
    wait.until(lambda d: (d.find_element(By.ID, "publishedReleaseLink").get_attribute("href") or "").endswith("/v99.10"))
    assert driver.find_element(By.ID, "publishedReleaseLink").get_attribute("href") == "https://github.com/nskaran00/FinanceAppTest/releases/tag/v99.10"
    driver.execute_script("document.getElementById('dismissRelease').click()")
    assert driver.execute_script("return document.getElementById('publishedRelease').hidden")
    res = driver.execute_script("""
      const bootErr = getComputedStyle(document.getElementById('bootErrorBanner')).display !== 'none';
      const version = document.getElementById('appVersionBadge')?.textContent?.trim();
      switchTab('settings');
      syncCurrencyLockUI();
      const ccyLockedWithData = document.getElementById('cfgCurrency').disabled === true;
      document.getElementById('cfgCurrencyUnlockCheck').checked = true;
      syncCurrencyLockUI();
      const ccyUnlockedByCheckbox = document.getElementById('cfgCurrency').disabled === false;
      runDataHealthCheck();
      const healthText = document.getElementById('dataHealthResults')?.textContent || '';
      return {
        bootErr, version, ccyLockedWithData, ccyUnlockedByCheckbox,
        hasConservationPass: healthText.includes('Account Balance Conservation Check passed')
      };
    """)
    print("BROWSER SMOKE:", json.dumps(res, indent=2))
    # Verify clicking edit icon on Categories opens #renameModal and renames cleanly
    rename_res = driver.execute_script("""
      if (typeof switchTab === 'function') switchTab('settings');
      const editBtn = document.querySelector('#chipCategories .chip-edit, [data-action="cascade-rename"][data-kind="Categories"]');
      if (!editBtn) return { foundBtn: false };
      editBtn.click();
      const modal = document.getElementById('renameModal');
      const openOk = Boolean(modal && modal.style.display === 'flex');
      const oldV = document.getElementById('renameOldVal') ? document.getElementById('renameOldVal').value : '';
      if (document.getElementById('renameNewVal')) document.getElementById('renameNewVal').value = oldV + ' Renamed';
      if (typeof executeCascadingRename === 'function') executeCascadingRename();
      const closedOk = Boolean(modal && modal.style.display === 'none');
      const stackedOk = !document.getElementById('cfgUiMode').closest('.grid-2');
      return { foundBtn: true, openOk, closedOk, stackedOk, oldV };
    """)
    print("RENAME MODAL SMOKE:", json.dumps(rename_res, indent=2))
    assert rename_res.get("foundBtn") and rename_res.get("openOk") and rename_res.get("closedOk") and rename_res.get("stackedOk")
    assert not res["bootErr"] and res["version"] == "v" + expected_version
    # NEW-01 Regression Gate: Press Enter on #navItemSplits & verify zero SEVERE console errors
    nav_el = driver.find_element(By.ID, "navItemSplits")
    driver.execute_script("arguments[0].focus();", nav_el)
    nav_el.send_keys(Keys.ENTER)
    time.sleep(0.2)
    splits_active = driver.execute_script("return document.getElementById('tab-splits').classList.contains('active');")
    severe_logs = [l for l in driver.get_log("browser") if l.get("level") == "SEVERE"]
    print("KEYBOARD NAV SMOKE:", json.dumps({"splitsActive": splits_active, "severeConsoleCount": len(severe_logs)}))
    assert splits_active, "Pressing Enter on #navItemSplits did not activate Splits tab!"
    assert len(severe_logs) == 0, f"Found SEVERE browser console errors: {severe_logs}"
    assert res["ccyLockedWithData"] and res["ccyUnlockedByCheckbox"] and res["hasConservationPass"]

    # AUD-03 DOM-XSS Gate: malicious member name in SplitGroups must NOT inject DOM nodes
    xss_res = driver.execute_script("""
      configMap.SplitGroups = [{ name: 'Trip', members: ['Alice', '</option><img id="xssProbe" src="x">'] }];
      populateSplitModalDropdowns();
      return { xssInjected: Boolean(document.getElementById('xssProbe')) };
    """)
    print("DOM-XSS SMOKE:", json.dumps(xss_res))
    assert not xss_res["xssInjected"], "AUD-03 DOM-XSS regression detected in populateSplitModalDropdowns!"

    # AUD-10 WCAG 2.2 AA Gate: 0 unlabeled buttons & 0 unlabeled form inputs
    wcag_res = driver.execute_script("""
      const btns = Array.from(document.querySelectorAll('button'));
      const unlabeledButtons = btns.filter(b => !(b.textContent || '').trim() && !b.getAttribute('aria-label') && !b.getAttribute('aria-labelledby')).length;
      const inputs = Array.from(document.querySelectorAll('input:not([type="hidden"]), select, textarea'));
      const inputsWithoutLabel = inputs.filter(el => {
        if (el.getAttribute('aria-label') || el.getAttribute('aria-labelledby')) return false;
        if (el.closest('label')) return false;
        if (el.id && document.querySelector('label[for="' + CSS.escape(el.id) + '"]')) return false;
        return true;
      }).length;
      return { totalButtons: btns.length, unlabeledButtons, totalInputs: inputs.length, inputsWithoutLabel };
    """)
    print("WCAG SMOKE:", json.dumps(wcag_res))
    assert wcag_res["unlabeledButtons"] == 0, f"Unlabeled buttons found: {wcag_res}"
    assert wcag_res["inputsWithoutLabel"] == 0, f"Unlabeled inputs found: {wcag_res}"

    # NEW-05: Multi-Viewport Responsive & Integrity Alert Suite (Desktop, Tablet, Mobile, Small Mobile)
    viewports = [
        ("Desktop", 1440, 900),
        ("Tablet", 768, 1024),
        ("Mobile", 390, 844),
        ("SmallMobile", 320, 568),
    ]
    for vp_name, vp_w, vp_h in viewports:
        driver.set_window_size(vp_w, vp_h)
        time.sleep(0.2)
        vp_res = driver.execute_script("""
          db.Investments = [];
          db.Liabilities = [];
          db.Accounts = [
            { AccountID: 'DUP1', AccountName: 'Checking', Type: 'Bank', InitialBalance: 100, IsLiquid: true },
            { AccountID: 'DUP2', AccountName: 'checking ', Type: 'Bank', InitialBalance: 200, IsLiquid: true }
          ];
          db.Transactions = [{ TransactionID: 'U1', Date: '2026-02-01', Type: 'TRANSFER', Amount: 50, SourceAccount: 'Missing', DestinationAccount: 'Checking' }];
          if (typeof switchTab === 'function') switchTab('dashboard');
          refreshUI();
          const t = getGlobalTotals();
          const insightText = (document.getElementById('healthInsightsList') || document.body).innerText || '';
          const overflow = document.documentElement.scrollWidth - window.innerWidth;
          return {
            netWorth: t.netWorth,
            unassigned: t.unassignedBalance,
            dupCount: (t.duplicateAccounts || []).length,
            hasUnassignedAlert: insightText.includes('Unassigned Account Balance'),
            hasDupAlert: insightText.includes('Duplicate Account Rows Detected'),
            overflow: overflow
          };
        """)
        vp_logs = [l for l in driver.get_log("browser") if l.get("level") == "SEVERE"]
        print(f"VIEWPORT SMOKE [{vp_name} {vp_w}x{vp_h}]:", json.dumps(vp_res), f"SEVERE={len(vp_logs)}")
        assert vp_res["netWorth"] == 300, f"{vp_name}: Expected netWorth 300, got {vp_res}"
        assert vp_res["unassigned"] == -50, f"{vp_name}: Expected unassigned -50"
        assert vp_res["dupCount"] == 1, f"{vp_name}: Expected dupCount 1"
        assert vp_res["hasUnassignedAlert"] and vp_res["hasDupAlert"], f"{vp_name}: Missing integrity alerts"
        assert len(vp_logs) == 0, f"{vp_name}: Severe console errors: {vp_logs}"


    # v1.41 Regression Smoke Checks (Light Mode Neutral Gray, Status Bar Theme, Settings Sub-Tabs, Validation Highlight, Dropdown Focus, Mobile Voice Modal, Splits Stack)
    driver.set_window_size(390, 844)
    time.sleep(0.2)
    v141_res = driver.execute_script('''
      // 1. Light mode neutral gray & meta theme-color
      configMap.ThemeMode = 'light';
      applyBranding();
      const lightMeta = document.getElementById('metaThemeColor').content;
      const lightBg = getComputedStyle(document.documentElement).getPropertyValue('--bg-main').trim();
      configMap.ThemeMode = 'dark';
      applyBranding();
      const darkMeta = document.getElementById('metaThemeColor').content;

      // 2. Settings sub-tabs & cross-pane search
      switchTab('settings');
      switchSettingsSubTab('security');
      const secActive = document.querySelector('.settings-pane[data-settings-pane="security"]').classList.contains('active');
      filterSettingsCards('Archive');
      const searchCnt = document.getElementById('settingsSearchCount').textContent;
      filterSettingsCards('');

      // 3. setVal historical preservation
      setVal('tCat', 'Historical Legacy Cat 2019');
      const catPreserved = document.getElementById('tCat').value === 'Historical Legacy Cat 2019';

      // 4. Required field visible highlight
      openModal('txnModal');
      setVal('tType', 'EXPENSE');
      if (typeof handleTxnTypeChange === 'function') handleTxnTypeChange();
      setVal('tAmount', '');
      submitRecord('Transactions', 'txnModal');
      const hasInvalidClass = document.getElementById('tAmount').classList.contains('omb-field-invalid');
      closeModal('txnModal');

      // 5. Mobile Voice modal zero horizontal overflow
      openVoiceModal();
      const voiceOverflow = document.documentElement.scrollWidth - window.innerWidth;
      closeVoiceModal();

      // 6. Version check
      const ver = getAppVersion();

      return { lightMeta, lightBg, darkMeta, secActive, searchCnt, catPreserved, hasInvalidClass, voiceOverflow, ver };
    ''')
    print("v1.41 REGRESSION SMOKE:", json.dumps(v141_res))
    assert v141_res["lightMeta"] == "#e6e8eb", f"Expected light meta #e6e8eb, got {v141_res}"
    assert v141_res["lightBg"] == "#e6e8eb", f"Expected light --bg-main #e6e8eb, got {v141_res}"
    assert v141_res["darkMeta"] == "#0b0f19", f"Expected dark meta #0b0f19, got {v141_res}"
    assert v141_res["secActive"] is True, f"Settings sub-tab failed: {v141_res}"
    assert "sections" in v141_res["searchCnt"], f"Settings search failed: {v141_res}"
    assert v141_res["catPreserved"] is True, f"setVal historical value failed: {v141_res}"
    assert v141_res["hasInvalidClass"] is True, f"Required field highlight failed: {v141_res}"
    assert v141_res["voiceOverflow"] <= 2, f"Voice modal horizontal overflow on mobile: {v141_res}"
    assert v141_res["ver"] == expected_version, f"Expected version {expected_version}, got {v141_res}"


    # v1.44 End-to-End Lifecycle Smoke Checks (Linked Cache Persistence, Offline Banner, Fresh-Sheet Onboarding, Always-Visible Currency Lock, PWA Mic Notice)
    v142_res = driver.execute_script('''
      // 1. Always-visible Base Currency Lock (Unlocked when empty, Locked when data exists)
      switchTab('settings');
      switchSettingsSubTab('general');
      db.Transactions = [];
      db.Accounts = [];
      db.Investments = [];
      db.Liabilities = [];
      db.Splits = [];
      db.Goals = [];
      db.PendingReview = [];
      document.getElementById('cfgCurrencyUnlockCheck').checked = false;
      syncCurrencyLockUI();
      const lockWrapVisibleEmpty = getComputedStyle(document.getElementById('cfgCurrencyLockWrap')).display !== 'none';
      const lockTextEmpty = document.getElementById('cfgCurrencyLockStatus').textContent;

      db.Transactions = [{ TransactionID: 'T1', Date: '2026-12-30', Type: 'EXPENSE', Amount: 100 }];
      syncCurrencyLockUI();
      const lockWrapVisibleData = getComputedStyle(document.getElementById('cfgCurrencyLockWrap')).display !== 'none';
      const lockTextData = document.getElementById('cfgCurrencyLockStatus').textContent;

      // 2. Voice modal in PWA bridge mode must NOT show Google Apps Script iframe warning
      window.google = { script: { run: { __isPwaBridge: true } } };
      openVoiceModal();
      const gasNoticeDisplayPwa = document.getElementById('voiceGasNotice').style.display;
      closeVoiceModal();

      // 3. Fresh empty Sheet resets OnboardingDone cleanly
      db = hydrateApplicationPayload({ Config: [], Transactions: [], Accounts: [], Liabilities: [], Investments: [], Splits: [], Goals: [], PendingReview: [], History: [] });
      parseConfig();
      const onboardReset = configMap.OnboardingDone === '';

      // 4. Linked Sheet with cached live data NEVER falls back to Sandbox Demo Data
      const realCache = {
        Config: [{ SettingKey: 'CurrencyLocale', SettingValue: 'INR|en-IN' }, { SettingKey: 'OnboardingDone', SettingValue: 'true' }],
        Transactions: [{ TransactionID: 'REAL-999', Date: '2026-12-30', Type: 'EXPENSE', Category: 'Groceries', SourceAccount: 'MyRealBank', Amount: 777, Notes: 'Real Cached Entry' }],
        Accounts: [{ AccountID: 'ACC-R1', AccountName: 'MyRealBank', AccountType: 'Bank', InitialBalance: 5000, IsLiquid: true }],
        Liabilities: [], Investments: [], Splits: [], Goals: [], PendingReview: [], History: []
      };
      const _origLoadLiveCache = window.loadLiveCache;
      window.loadLiveCache = () => realCache;
      window.OpenMoneybookPWA = {
        getAuthStatus: () => ({ connected: false, linked: true, spreadsheetId: 'real_sheet_id_123', spreadsheetTitle: 'Real Sheet' }),
        getOfflineQueueCount: () => 0,
        getQueuedRecordIds: () => new Set()
      };
      backgroundSync(true);
      const loadedRealTxn = (db.Transactions || []).some(t => t.TransactionID === 'REAL-999');
      const badgeAfterPaused = document.getElementById('envModeBadge').textContent;

      // Cleanup mock globals
      window.loadLiveCache = _origLoadLiveCache;
      delete window.google;
      delete window.OpenMoneybookPWA;

      return { lockWrapVisibleEmpty, lockTextEmpty, lockWrapVisibleData, lockTextData, gasNoticeDisplayPwa, onboardReset, loadedRealTxn, badgeAfterPaused };
    ''')
    print("v1.44 LIFECYCLE SMOKE:", json.dumps(v142_res))
    assert v142_res["lockWrapVisibleEmpty"] is True and "Unlocked" in v142_res["lockTextEmpty"], f"Empty currency lock failed: {v142_res}"
    assert v142_res["lockWrapVisibleData"] is True and "Locked" in v142_res["lockTextData"], f"Data currency lock failed: {v142_res}"
    assert v142_res["gasNoticeDisplayPwa"] == "none", f"Voice GAS notice wrongly shown in PWA mode: {v142_res}"
    assert v142_res["onboardReset"] is True, f"OnboardingDone did not reset on fresh Sheet: {v142_res}"
    assert v142_res["loadedRealTxn"] is True, f"Linked Sheet fell back to sandbox instead of real cached data: {v142_res}"
    assert "Reconnect" in v142_res["badgeAfterPaused"] or "Offline" in v142_res["badgeAfterPaused"], f"Unexpected badge: {v142_res}"


    # v1.44 Mutually Exclusive Cloud & Sync Options + Setup Doctor Cache Smoke
    v143_res = driver.execute_script('''
      // 1. Setup Doctor shows offline cache enabled even when AuthEnabled=true (Privacy Screen Cover)
      configMap.AuthEnabled = 'true';
      configMap.SharedDeviceMode = 'false';
      renderSetupDoctor();
      const docGridText = document.getElementById('setupDoctorGrid').textContent;
      const cacheEnabledWithPrivacyCover = docGridText.includes('Enabled for offline');
      configMap.AuthEnabled = 'false';

      // 2. Mutually exclusive Option 1 vs Option 2 in Settings -> Cloud & Sync
      window.OpenMoneybookPWA = {
        getAuthStatus: () => ({ connected: true, linked: true, linkMode: 'fresh', legacySheetsScope: false, email: 'a@b.com', spreadsheetId: 'sheet_opt1', spreadsheetTitle: 'Fresh Sheet', spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/sheet_opt1/edit', clientIdConfigured: true }),
        getClientId: () => '123.apps.googleusercontent.com',
        getOAuthRedirectUri: () => 'https://nskaran00.github.io/FinanceAppTest/oauth-callback.html',
        getOfflineQueueCount: () => 0,
        getQueuedRecordIds: () => new Set()
      };
      refreshPwaSettingsUi();
      const opt1ActiveOpt2Disabled = (
        document.getElementById('pwaOpt1Badge').style.display !== 'none' &&
        document.getElementById('pwaOpt2Card').style.opacity === '0.45' &&
        document.getElementById('pwaExistingSheetInput').disabled === true &&
        document.getElementById('btnPwaLinkExisting').disabled === true
      );

      window.OpenMoneybookPWA.getAuthStatus = () => ({ connected: false, linked: true, linkMode: 'existing', legacySheetsScope: true, email: 'a@b.com', spreadsheetId: 'sheet_opt2', spreadsheetTitle: 'Existing Sheet', spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/sheet_opt2/edit', clientIdConfigured: true });
      refreshPwaSettingsUi();
      const opt2ActiveOpt1Disabled = (
        document.getElementById('pwaOpt2Badge').style.display !== 'none' &&
        document.getElementById('pwaOpt1Card').style.opacity === '0.45' &&
        document.getElementById('btnPwaSignIn').disabled === true &&
        document.getElementById('btnPwaReconnectBar').style.display !== 'none'
      );

      window.OpenMoneybookPWA.getAuthStatus = () => ({ connected: false, linked: false, linkMode: '', legacySheetsScope: false, email: '', spreadsheetId: '', spreadsheetTitle: '', spreadsheetUrl: '', clientIdConfigured: true });
      refreshPwaSettingsUi();
      const bothEnabledUnlinked = (
        document.getElementById('pwaOpt1Card').style.opacity === '1' &&
        document.getElementById('pwaOpt2Card').style.opacity === '1' &&
        document.getElementById('btnPwaSignIn').disabled === false &&
        document.getElementById('pwaExistingSheetInput').disabled === false
      );

      delete window.google;
      delete window.OpenMoneybookPWA;
      return { cacheEnabledWithPrivacyCover, opt1ActiveOpt2Disabled, opt2ActiveOpt1Disabled, bothEnabledUnlinked };
    ''')
    print("v1.44 SMOKE:", json.dumps(v143_res))
    assert v143_res["cacheEnabledWithPrivacyCover"] is True, f"Setup Doctor wrongly says cache disabled with Privacy Cover: {v143_res}"
    assert v143_res["opt1ActiveOpt2Disabled"] is True, f"Option 1 active did not disable Option 2: {v143_res}"
    assert v143_res["opt2ActiveOpt1Disabled"] is True, f"Option 2 active did not disable Option 1: {v143_res}"
    assert v143_res["bothEnabledUnlinked"] is True, f"Unlinking did not re-enable both options: {v143_res}"


    # v1.44 FAB Persistence After Confirm/Escape + Offline Missing-Chart Resilience Smoke
    v144_res = driver.execute_script('''
      // 1. Open customConfirmModal (hides FABs), then close via closeConfirm() -> FABs MUST reappear
      const cm = document.getElementById('customConfirmModal');
      cm.style.display = 'flex';
      syncModalFabVisibility();
      const hiddenWhileConfirmOpen = document.getElementById('floatingAddBtn').style.visibility === 'hidden';
      closeConfirm(false);
      const visibleAfterConfirmClose = (
        document.getElementById('floatingAddBtn').style.visibility !== 'hidden' &&
        document.getElementById('floatingMicBtn').style.visibility !== 'hidden'
      );

      // 2. Open modal, close via Escape key -> FABs MUST reappear
      openModal('txnModal', 'Test Esc');
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      const visibleAfterEscape = (
        document.getElementById('floatingAddBtn').style.visibility !== 'hidden' &&
        document.getElementById('floatingMicBtn').style.visibility !== 'hidden'
      );

      // 3. Simulate offline missing Chart global -> refreshUI() must NOT crash and must still render KPIs
      const _origChart = window.Chart;
      window.Chart = undefined;
      let chartOfflineThrew = false;
      try {
        refreshUI();
      } catch (e) {
        chartOfflineThrew = true;
      }
      window.Chart = _origChart;

      return { hiddenWhileConfirmOpen, visibleAfterConfirmClose, visibleAfterEscape, chartOfflineThrew };
    ''')
    print("v1.44 SMOKE:", json.dumps(v144_res))
    assert v144_res["hiddenWhileConfirmOpen"] is True, f"FAB should hide while confirm modal open: {v144_res}"
    assert v144_res["visibleAfterConfirmClose"] is True, f"FAB stayed hidden after closeConfirm: {v144_res}"
    assert v144_res["visibleAfterEscape"] is True, f"FAB stayed hidden after Escape: {v144_res}"
    assert v144_res["chartOfflineThrew"] is False, f"refreshUI threw when Chart is undefined: {v144_res}"

    # Real DOM with synthetic Sheet responses. Never request a user workbook.
    driver.execute_cdp_cmd("Emulation.setDeviceMetricsOverride", {"width":320,"height":568,"deviceScaleFactor":1,"mobile":True})
    privacy = driver.execute_async_script("""
      const done = arguments[0];
      (async () => {
        switchTab('settings');
        switchSettingsSubTab('general');
        document.querySelector('#accentPalette button[title="Jade"]').click();
        const picked = el('cfgColor').value === '#078259' && document.querySelectorAll('#accentPalette [aria-pressed=true]').length === 1;
        let responseBook = 'other';
        window.OpenMoneybookPWA = {signIn:async()=>{},getAuthStatus:()=>({connected:true,spreadsheetId:'active'})};
        window.google = {script:{run:{
          __isPwaBridge:true,
          withSuccessHandler(cb){ this.ok=cb; return this; },
          withFailureHandler(){ return this; },
          getApplicationState(){ this.ok(JSON.stringify({
            _sysInfo:{dbUrl:'https://docs.google.com/spreadsheets/d/'+responseBook+'/edit'},
            Config:[{SettingKey:'AuthEnabled',SettingValue:false}]
          })); }
        }}};
        configMap.AuthEnabled='true';
        configMap.AuthPassphraseHash='pbkdf2$test';
        checkAppSecurityState();
        el('lockHelp').open=true;
        const cover=el('appLockScreen');
        const layout=cover.scrollWidth<=cover.clientWidth && getComputedStyle(cover).overflowY==='auto';
        const linked=el('recoverySheet').href==='https://docs.google.com/spreadsheets/d/active/edit';
        await recheckPrivacy();
        const rejected=isAppLocked && getComputedStyle(cover).display==='flex';
        responseBook='active';
        await recheckPrivacy();
        done({picked,layout,linked,rejected,unlocked:!isAppLocked && getComputedStyle(cover).display==='none'});
      })().catch(err=>done({error:String(err)}));
    """)
    print("PRIVACY & ACCENT:",privacy)
    assert "error" not in privacy and all(privacy.values())

    # Use a local origin for actual IndexedDB persistence, with a synthetic bridge.

    class EmptyOrigin(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.end_headers()
            self.wfile.write(b"<html></html>")

    origin = ThreadingHTTPServer(("127.0.0.1", 0), EmptyOrigin)
    threading.Thread(target=origin.serve_forever, daemon=True).start()
    driver.get("http://127.0.0.1:%d/" % origin.server_port)
    bridge = Path(ROOT, "sheets-api.js").read_text()
    driver.execute_script("""
      localStorage.setItem('omb_offline_outbox_v1',JSON.stringify([{qid:'legacy',method:'insertRecord',args:[]}]));
    """)
    driver.execute_script(bridge)
    result = driver.execute_async_script("""
      const done=arguments[0];
      const h=OpenMoneybookPWA.__testHooks;
      h.state.spreadsheetId='book';h.state.email='owner@example.invalid';
      Promise.all(['a','b'].map(id=>h.queueOfflineOp('insertRecord',['Transactions',{TransactionID:id}])))
        .then(()=>done(h.loadOutbox().length)).catch(err=>done(String(err)));
    """)
    assert result == 3, result
    driver.refresh()
    driver.execute_script(bridge)
    result = driver.execute_async_script("""
      const done=arguments[0], app=OpenMoneybookPWA, h=app.__testHooks;
      h.state.spreadsheetId='book';h.state.email='owner@example.invalid';
      const inserted=[];
      h.rpc.insertRecord=async(name,row)=>inserted.push(row.TransactionID);
      app.flushOfflineQueue().then(()=>done([inserted,app.getUnboundCount(),app.getOfflineQueueCount()])).catch(err=>done(String(err)));
    """)
    origin.shutdown()
    origin.server_close()
    assert result == [['a','b'],1,0],result
    print("INDEXEDDB RESTART & FIFO:",result)

    print("ALL BROWSER SMOKE ASSERTIONS PASSED (4 VIEWPORTS)!")
finally:
    server.shutdown()
    server.server_close()
    driver.quit()

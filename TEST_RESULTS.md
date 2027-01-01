# OpenMoneybook 1.49.1 local verification

- 360 regression checks passed for three time zones at three clocks, including the New Year boundary.
- 40 focused tests passed, including copy-only migration against simulated Google responses, account verification, queue recovery and simulated native session restoration.
- 58 Apps Script interruption scenarios completed. Four Chromium viewport checks and 22 browser assertions passed. These include the group shortcut and visible members, simulated platform download selection and failed update requests.
- Web and native bundles built locally. Capacitor and Tauri wrapper generation completed. Live Google authorization, Google Picker, Drive copy permissions, physical upgrades and hosted release workflows require deployment verification. The source package contains no compiled installers.

## Earlier baseline evidence

The following is historical and does not certify the new version.

# OpenMoneybook 1.49.0 release candidate verification

**Decision for 1 January 2027** — Ready for a controlled trial with synthetic data. Public financial use still requires the live sign-offs in [the manual checklist](OpenMoneybook_1.49.1_Checklist.md). No personal Google workbook was accessed or changed.

## Results from the source package

| Check | Observed result | Coverage boundary |
| --- | --- | --- |
| Main suite | 360 of 360 checks passed in each of UTC, Asia/Kolkata and America/Los_Angeles. All three also passed with each of two simulated New Year clocks, for 3,240 passing executions. | 360 distinct regression checks, including source assertions. Some earlier implementation-specific expectations changed to exercise the new writer and setup. |
| Queue and targeted regression suites | 17 queue and connection tests and 21 remediation tests passed. | Mock Google Sheets transport, storage, service worker failure and simulated Windows and Android bridges. Each native test ran the hosted callback script and Web Crypto, including a previous-version token, profile restart, expiry, unexpected identity and sign-out. No real Google login. |
| Apps Script failure injection | 58 simulated before/after write interruptions. Six retained the original state, 52 reached the completed state after recovery, zero unexpected summaries. | Archive, approval, rename and deletion in an in-memory Sheet shim. Comparisons cover the selected ledger fields and receipts. |
| Calculation checks | Passed in all three time zones. Six loan fixtures agreed in the client and Apps Script. The 1,000 shared bill, 400 own share and 600 reimbursement resulted in a 400 net cash decrease. | Seeded JPY, USD and KWD checks include 1,000 equal and 1,000 percentage allocations per currency plus 20 balance checkpoints per currency. No lender or market feed integration. |
| Chromium | Four Selenium viewport checks passed at 1440×900, 768×1024, 390×844 and 320×568. A separate Playwright run passed 19 checks including mobile and desktop picker interactions and mocked native link opening. | Browser storage, local rollover, quota rollback, JSON save and restore, incomplete archive rejection, pending details, actual download, offline shell and a mocked Google reconnect followed by PIN unlock. Native save dialogs were not run. |
| Accessibility | No rule violations reported by axe-core 4.10.3 on the 11 sampled tabs at widths 1440, 390 and 320 in the default theme. | Automated scan of the visible state, with modal overlays closed. Small touch targets remain. Other themes, screen readers, full keyboard flows and zoom still require manual testing. |
| Build checks | Clean npm install, web bundle assembly, source syntax, shell syntax, five workflow files and JSON parsing passed. Android project generation, plugin injection, Capacitor sync, Tauri project generation, Rust injection and icon creation completed. | Linux, Node 24.24.0, Python 3.12 and headless Chromium 133. No Windows build environment, Android SDK, publisher credentials or connected devices. No installer compilation, signing, deployment or upgrade certification. |

## Capacity sample

The test creates synthetic expenses of 10 against an opening 2,000,000. These are median in-memory totals times over three samples in the test environment, excluding rendering, storage, Google calls and device overhead. They do not establish a supported size limit.

| Rows | Totals calculation | Final net worth |
| ---: | ---: | ---: |
| 1,000 | 6.07 ms | 1,990,000 |
| 10,000 | 56.01 ms | 1,900,000 |
| 50,000 | 312.62 ms | 1,500,000 |
| 100,000 | 551.60 ms | 1,000,000 |

The 100,000-row compact payload was 11,488,891 bytes. Full reads, large writes, temporary recovery sheets, local quotas and transaction limits can still be costly. Use a production-sized test copy on each target platform. Requests can fail if a spreadsheet lacks capacity for recovery copies.

## Reproduce

Use Bash from the extracted project root. The baseline Node tests run without a package installation. Use a clean profile and invented records.

~~~sh
set -e
bash -n pin_sri.sh
node -e 'const fs=require("fs"); for(const f of ["Code.gs","sheets-api.js","pwa-config.js","sw.js"]) new Function(fs.readFileSync(f,"utf8"))'
node --test tests/queue_recovery.js tests/remediation.js
node tests/gas_interruptions.js
for zone in UTC Asia/Kolkata America/Los_Angeles
do
  TZ="$zone" node tests/run_tests.js
  TZ="$zone" node tests/math_reference.js
  for when in 2026-12-31T18:35:00Z 2027-01-01T16:00:00Z
  do
    TZ="$zone" CLOCK="$when" node -r ./tests/clock.cjs tests/run_tests.js
  done
done
node --expose-gc tests/math_reference.js --bench
npm ci --ignore-scripts
node scripts/build_web.js _site trial
~~~

For the browser tests install Python, Selenium, Playwright and Chromium. Selenium also needs a compatible Chrome installation and driver. In the original test environment a launcher supplied the local Chrome and driver paths. Playwright can use the CHROME environment variable or its own browser. The optional accessibility script reads AXE from a local installation of axe-core.

~~~sh
python -m pip install selenium playwright
python -m playwright install chromium
python tests/browser_smoke.py
python tests/recovery_browser.py
npm install --prefix ../omb-accessibility --ignore-scripts axe-core@4.10.3
AXE=../omb-accessibility/node_modules/axe-core/axe.min.js python tests/accessibility.py
~~~

## Remaining release decisions

- Run real same-signer upgrades on Android and both Windows installer families. Validate Google authorization, account switching, actual callback routing, token expiry, background termination, real backup destinations and locked widgets.
- Confirm a live private Apps Script deployment with strict owner identity. Use separate test files for native/direct and Apps Script writers. Their locking mechanisms do not coordinate.
- Reconcile manual sorts or interruptions when hidden recovery sheets remain. A manual edit outside the app may leave active rows inconsistent before the app detects it. Direct v1.47 archives interrupted at an unknown stage require manual comparison.
- The app can keep an unexpired token and Sheet binding. It cannot renew every expired session silently. The native authorization path still uses a trusted HTTPS callback receiving a token fragment. Longer-term work includes an authorization-code flow and independent review of auth, release dependencies and parser security.
- A read cache is a convenience. Some screens show local changes before server acknowledgement. Verify the status and the actual Sheet before relying on totals. Spreadsheet exports and local JSON backups do not reproduce Google permissions, historical revisions, formula execution or pending operations.

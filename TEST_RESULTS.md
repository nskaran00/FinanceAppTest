# OpenMoneybook 1.50.0 local verification

**Release candidate for device testing.** These results cover the source and simulated integrations. Do not treat a passing test suite as a guarantee of accurate financial data or successful deployment.

| Local check | Result |
|---|---|
| Regression suite | 360 passed per run, nine runs across UTC, Asia/Kolkata and America/Los_Angeles, including two fixed New Year boundary clocks |
| Queue and remediation tests | 40 passed, including simulated native token renewal, wrong-account rejection, upgrade session restoration and sign-out |
| Apps Script interruption simulation | 58 cases, 6 retained the original state and 52 completed |
| Financial reference comparisons | Passed in three time zones |
| Chromium smoke tests | Passed at 1440, 768, 390 and 320 pixels |
| Chromium recovery and interaction tests | 34 checks passed, including About, lock, compact status, blank and voice-tagged drafts, linked payment isolation, invalid amounts and duplicate IDs, offline replay and reconnect with PIN |
| Accessibility and layout checks | 12 tabs at three widths, with automated accessibility scans at 1440 and 390 pixels |
| Packaging | Browser and native web assets built. Android and Windows wrapper sources generated with test OAuth configuration. Workflow YAML and Bash syntax checked. |

## Outstanding release checks

Run the included checklist on disposable data. This environment did not compile, install or sign the native binaries, execute GitHub Actions, access a real Google account, run a live Apps Script deployment or test a physical upgrade. In particular, test the optional Android and Windows renewal implementations and confirm the existing signing identities before distributing. No real financial data was used. Prior unlinked bill payments remain ordinary transactions.

# OpenMoneybook v1.50.0 manual verification checklist

**Start here.** Use this checklist with the v1.50.0 release candidate for upgrades from v1.47 through v1.49.1. Do the first ten checks on a disposable copy. Save the detailed audit table for the second round. No check below has been signed off on your devices or live account.

Test date __________  Tester __________  Build / commit __________

Windows version and installer __________  Android model and version __________

Test workbook ID ending __________  Expected account __________  Last successful backup __________

## First checks after deployment

Start with a disposable copy of the database and record its Sheet ID. Make a separate backup of any pending changes. Keep the existing installation and profile intact. Stop the trial if a check fails and keep the original data for comparison.

- [ ] **Upgrade** from v1.49.1 using the same installer family and signing identity. Reopen from each normal shortcut. About should show v1.50.0 and the expected commit. Compare the installed version, original Sheet ID, balances, PIN and pending count. Repeat on Windows EXE, MSI, signed Android and the installed web app. For Apps Script update the existing deployment.
- [ ] **Reconnect** the original account after an idle period longer than an hour. With native renewal configured, test silent renewal after the first consent. Revoke consent on the test account. The header and Cloud & Sync must provide a working Reconnect button for either link mode. A wrong account must leave pending work intact. Confirm no extra Sheet appears.
- [ ] **Lock** with the toolbar, L and Ctrl+Shift+L. Check that typing in an input does not lock the app. Restart locked with an expired session. Cancel sign-in, retry, then reconnect. Confirm a wrong PIN keeps the cover up and the correct PIN opens the same data. Test offline with a private cached copy and with caching disabled. A missing copy must offer recovery when back online.
- [ ] **Offline sync** by disconnecting, adding a distinctive ₹42 test expense, restarting and inspecting the pending values and JSON backup. Restore the network with the app open and unlocked. Check one row on the original Sheet, one deduction of ₹42 and an empty queue. Repeat with a brief network interruption during sync. A conflicting edit should remain visible for review. Leave the app idle with no edits and check for false pending warnings.
- [ ] **Pending Review** on a narrow and wide screen. Add a blank row, dictate another and reopen each. Change type, date, category, vaults and payment mode. Reopen to check saved values. Drafts must leave balances unchanged. Approve once and confirm one transaction.
- [ ] **Recurring payments** on an empty test month. Add a ₹200 bill, an unrelated ₹100 expense and a draft. Confirm neither expense nor draft appears in Confirmed Recurring Payments. Use Mark as Paid offline. Check the pending status. Reconnect and verify only the confirmed ₹200 appears. Check search, edit, month changes and duplicate submission. Previous versions did not reliably link payments. Check older records under All Transactions before marking anything paid.
- [ ] **Small screens** at 320 and 390 pixels. Check status, offline badge, lock and circular sync icon. On Android press Back once at the root and verify “Press again to exit app”. Press again to exit. Check that Back first closes an open dialog.
- [ ] **About** opens from the menu and with A. Confirm build, update status, release, source and issue links. Verify the download matches the installation. On web and installed PWA try refreshing after saving pending work.
- [ ] **Data errors** on a copy only. Duplicate a transaction ID or enter invalid amount text and reload. Confirm that unverified totals are withheld. Repair the copy, sync and compare with the baseline.
- [ ] **Release workflow** on a test repository. Confirm the main workflow calls CI, both installers and Pages, then packages the same commit. Check the named Source ZIP extracts at the root. Keep manual workflows for targeted builds. Remove any obsolete beta workflow left over from a previous upload after reviewing the repository diff.

## Additional deployment checks

Use test data. Keep a separate backup and a record of the current Sheet ID, user, balances, pending count and installed build. Test EXE over EXE, MSI over MSI and Android with the previous signing key. Stop if an upgrade requires deleting application data.

- [ ] **Release** — Check that the same commit produced the named flat Source ZIP, Web ZIP, APK, EXE, MSI and SHA256SUMS. Check the tag, signatures and version metadata. A debug APK is unsuitable for production upgrades.
- [ ] **Fresh install and upgrades** — Test clean profiles and upgrades from v1.47, v1.48, v1.49.0 and v1.49.1. Close the app before installing. Open from Start, desktop and any pinned shortcut. Confirm v1.50.0 in the OS and About. If a pinned shortcut opens a different executable, compare its target and repin the correct installation.
- [ ] **Offline and locked upgrades** — Try a restart offline with one pending change and privacy lock active. The PIN cover must remain. Reconnect using the original account after expiry. Check the Sheet ID, row counts, pending details, saved preferences, group membership and balances. Sync once and check that the record appears exactly once.
- [ ] **Updates** — Select About → Software Update → Check for Updates. Verify the current device, installed version and stable release link. Try offline, then retry online. An unsuccessful request must report a failure. Test a newer stable release in staging. Prereleases must stay out of the stable check.
- [ ] **Update targets** — Verify Windows EXE, Windows MSI, Android signed APK and Apps Script Source ZIP separately. An uncertain Windows installation should offer the release page only. Browser and installed PWA should refresh or restart safely. Check a pending form blocks a restart.
- [ ] **Older layouts** — Test Option 2 with a renamed workbook and a copy with reordered columns. Decline migration once. Confirm no original data changed. Accept the copy prompt, inspect the new file in Drive and compare formulas, archives, IDs and totals. Verify the original is unchanged. Link the verified copy explicitly and use its new ID on other devices. Keep both files.
- [ ] **Invalid workbook** — Duplicate a header or remove a required financial column in a disposable copy. The app should identify the tab and issue and prevent linking. Test an incorrect account and deny optional permissions.
- [ ] **Groups** — Create Roommates with You, Alex and Sam. Verify all names under the count. Edit membership, rename a friend and restart. Check narrow screens, long names and both themes.
- [ ] **Shortcut** — Search Settings for PIN, return to Splits and select Manage People & Groups. The search should clear, Lists & Friends should open and the correct card should scroll into view with a temporary accent outline.

## Before you upgrade

- [ ] **1. Protect the original.** In Google Sheets use File → Make a copy. Check all nine primary tabs, archived years and hidden tabs. Keep the original untouched. On both old devices check for unsent entries, save a separate queue backup if possible and record any warnings. A Sheet copy cannot include device-only edits. If the old app cannot export those entries, preserve its installation and storage.
- [ ] **2. Set up the comparison.** On a disposable v1.47 installation or separate test profile, link a test workbook. In Settings → Cloud & Sync record its exact ID and email. The ID is the part between /d/ and /edit in its URL. Use a Bank vault with 1,000 opening and a single expense of 100. Verify 900 and record the transaction ID. Use the same test Sheet on both native clients. Pause other writers.
- [ ] **3. Prepare the matching release.** Follow PWA_DEPLOYMENT_GUIDE.md. Publish the matching oauth-callback.html and web files to the registered HTTPS location. Preserve the original OAuth client, redirect, Android signing key, app identifiers and Windows profile. Do not uninstall, reset storage or switch from a signed release to a debug build. If an installer asks to uninstall, stop.

## First ten checks

Mark a box only after checking the actual Sheet as well as the app.

- [ ] **4. Upgrade Windows in place.** Close the old app while connected. Update using the same installer family, EXE over EXE or MSI over MSI. Reopen twice. The original test Sheet ID, transaction ID and 900 balance must match. A valid saved session should reopen without an app-forced account picker. Repeat with the other installer family on a separate profile if distributing both.
- [ ] **5. Upgrade Android in place.** Install the newer APK signed with the same key. Force-stop, reopen and restart the phone. Check the same three values and verify that no replacement workbook appeared in Drive. Android 6 or newer is needed for the encrypted session store. Recheck any widget after locking.
- [ ] **6. Test the original lock problem.** Enable Privacy Lock, lock the app and close it. Let the test session expire or revoke the test grant, then reopen. Try Reconnect Google Sheets on the cover. Cancel once. The cover must stay visible. Reconnect to the original account. Financial values must stay hidden until you enter the correct PIN. Try one incorrect PIN first. Repeat on both devices.
- [ ] **7. Check an idle session.** Let all prior changes sync. Lock, unlock, switch tabs, leave the app idle, restart and wait for the connection to settle. The pending financial count must stay at zero. An offline or paused status is possible. If a change appears, open View changes and record its method and time.
- [ ] **8. Inspect and back up real pending changes.** While connected, sync the test workbook once. Go offline. Enter a 42 expense named Offline coffee and a second supported edit, such as a goal. In the banner select View changes. Expand each entry and check the section, operation, ID, amount or other submitted value, time and attempts. Use Sync now in the panel while offline. It should explain the delay. Select Backup (.json), choose a private destination and open the saved file. Check queuedOperations and failedOperations, then find the amount 42. Cancel a second save and confirm the queue is unchanged. Restart offline and check again.
- [ ] **9. Reconnect and reconcile.** Restore connectivity. Allow auto-sync or press Sync Now. Refresh the Google Sheet independently. The coffee must appear once, Bank must be 858 and the other edit must appear in its own tab. Sync again and reopen both apps. IDs and counts must remain stable. Sign out deliberately and restart. The app must respect sign-out. A different account must never send the original user's queue.
- [ ] **10. Prove recovery.** After synchronization, use Help & DB → Ledger backup (.JSON). Open a separate, unlinked Local Sandbox. Use Import / Restore and confirm. Check row counts, Bank, archived years and three representative IDs. This replaces the sandbox. Never import into your only local copy. Repeat with one archive removed from a disposable JSON copy. The restore must stop without changing the sandbox.

**Pass condition for the first round** — Same workbook, same account, correct balances and no unexplained pending entries on either device. A renewed Google login can be required after token expiry, loss of stored credentials, changed permissions or Shared Device Mode. It must not force you to locate the workbook again when its binding survives. If v1.47 already lost the binding before this upgrade, use the recorded ID to link once. A protected backup starts only after a successful save by this version.

## Additional connection and appearance checks

Use disposable workbooks. If you already see several copies, identify the correct workbook by its ID and transaction history. Keep every copy until the records have been reconciled.

- [ ] **Connect without creating.** Record the number of files in Drive. Choose Connect Google Sheets, then Cancel. The file count stays unchanged. Confirm a new Sheet once and check the nine tabs and headers. A repeated click must not create a second file.
- [ ] **Recover the original.** Save the URL, rename the test Sheet, unlink and choose the previous workbook. Check its ID and original records. Try a second profile with several identically named files. Confirm the app waits for a selection. Use Option 2 if restricted Drive access hides the original.
- [ ] **Link by URL and ID.** In Option 2 paste the original URL while signed out. Choose the original Google account. Repeat with just the ID after unlinking. Reject an unrelated file, an invalid URL and a different account previously unassociated with this device's bound workbook. Confirm no new tabs or rows appeared in either file.
- [ ] **Check controls.** With either mode active, the URL input and Link Sheet button should be disabled. On unlink they should become available again. The URL field should have rounded corners, follow the theme and fit the phone screen.
- [ ] **Open Sheet.** Check the browser, Android and Windows with both modes. Verify the actual ID opened. With direct access enabled, check Open Core Database too.
- [ ] **Custom accent.** Use the current color circle on desktop and a phone. Drag the header, toggle Peek, try the hue and shade controls, enter #475AE6 and cancel. The original color should return. Repeat with Apply Color, save preferences and reopen. Test a narrow screen and rotation.
- [ ] **Source and binaries.** Confirm the CI browser test loads a local HTTP manifest without severe errors. Verify APK, EXE, MSI, Web ZIP, Source ZIP and SHA256SUMS. Compare the release commit to the successful run. Extract the named Source ZIP and check that Index.html and .github are directly at the root. A repeated version must leave the release unchanged.

## What to do when something is pending

| What you see | What to do |
| --- | --- |
| Pending or unconfirmed | Open View changes, expand the item and save the queue JSON. Compare the ID and submitted fields with the original Sheet. Retry only on that account. |
| Needs review | Inspect the reason and compare versions. Resolve the conflict first. Retry this change if it has not posted. Choose Already resolved on Sheet only when the exact intended entry is confirmed. This removes it from automatic replay and keeps a reviewed local copy. |
| Older entry without a verified account or workbook | Preserve this profile. It is isolated from automatic replay and the account-specific download. Reconcile from the original device with the workbook owner. Never substitute another user's identity. |
| No matching workbook, incomplete archive, hidden recovery tabs or inconsistent balance | Stop writing on every device. Make another full Sheet copy. Preserve both versions, any queue files and all hidden tabs. Follow the recovery notes below. |

**Two different JSON files** — The banner saves the verified account's pending and failed operations for inspection. It is not an automatically importable ledger. The Help & DB file contains ledger tables and archived years for local restore. Neither file is encrypted. Store both privately.

## Detailed issue register and acceptance tests

The checkboxes are for the person performing the manual test. “Implemented” identifies a source change. “Partial” identifies a remaining limitation. “Device test” and “Live test” require the indicated environment. Run destructive and interruption scenarios only on disposable fixtures. The source package includes automated simulations for hard-to-time failures.

### Data loss, concurrency and recovery

| Check | Change and status | How to verify and what must happen |
| --- | --- | --- |
| ☐ OM-01 | Local archive persistence · Implemented | Start with 1,000 and a 2024 expense of 100. Close before 2025. Restart, save a different setting, restart again. Opening remains 900. Selecting 2024 shows exactly one expense. |
| ☐ OM-02 | Concurrent sort protection · Partial | On a copy with A, B, C, edit A while another client sorts. Inspect every ID. A normal edit leaves B and C unchanged. If the sort races the commit, expect a recovery stop and retained original copies. Inspect hidden tabs. A manual sort can still change active rows before detection. |
| ☐ OM-03 | Bounded clear operations · Implemented | Open Clear All in Review with one item. Add a second item elsewhere before confirming. The new item must remain or the clear must stop. Repeat in History. Offline clear must never replay later. |
| ☐ OM-04 | Online annual close · Live test | Start with 1,000. Spend 10 in the closing year. Attempt offline close, then add 50 from another device. Reconnect and close online. Verify 940 and both archived records, or an explicit conflict before completion. |
| ☐ OM-05 | Archive content and headers · Implemented | Copy an active ID into its target archive with amount 999 instead of 10. Closing must stop. An empty target must receive a header before data. Inspect the active and archived IDs. |
| ☐ OM-06 | Restore conflicts · Implemented | Attempt to restore a deleted 90 transaction over an active 10 with the same ID. The original history copy must remain. Repeat for a closed year. |
| ☐ OM-07 | One approval per staged item · Implemented | Load the same staged expense in two windows. Approve in both. One posted transaction and one consumed review item are acceptable. A second posting is a failure. |
| ☐ OM-08 | Conflicting replay · Implemented | In a test fixture reuse a transaction ID with a different amount or vault. A conflicting change must remain inspectable. Retrying an identical insertion must leave one row. |
| ☐ OM-09 | Split and cash consistency · Live test | Settle 50, disconnect during saving and reconnect. Read the cash row and split history. Confirm one matching event and one cash effect, or neither before retry. A stale undo must leave the cash untouched. |
| ☐ OM-10 | Referenced vaults · Implemented | Rename Bank to Main. Check transactions, pending entries and linked records. Delete Main while it is referenced. Deletion must stop. An unsupported reference must be resolved before continuing. |
| ☐ OM-11 | Recovery banner and verified reload · Partial | Use an interrupted Apps Script close on a test copy. Resume and independently check the cutoff, opening balances and archive years. Old direct-writer closes with uncertain progress require manual reconciliation. |
| ☐ OM-12 | Journal and schema guards · Implemented | On a disposable Sheet, use a malformed or incomplete archive marker, then try a single entry and an import. Both must stop. Remove a primary tab on another copy. The app must not silently substitute an empty ledger. |

### Calculation and backup checks

| Check | Change and status | How to verify and what must happen |
| --- | --- | --- |
| ☐ OM-13 | Foreign investment totals · Implemented | INR base, two units bought at USD 10, purchase FX 80 and current **base-currency** quote 900 per unit. Assets and dashboard should agree on cost 1,600, value 1,800, gain 200 and return 12.5%. |
| ☐ OM-14 | Transaction precision · Implemented | In separate JPY and IDR fixtures try 1.25 through entry and import. Reject fractional amounts. Also reject zero ordinary expenses and amounts smaller than the currency's supported unit. |
| ☐ OM-15 | Three-decimal split status · Implemented | In KWD collect 0.496 against 0.500. The 0.004 balance must stay partial until paid. |
| ☐ OM-16 | Loan cutoff agreement · Implemented | Use a zero-rate loan with a 70,000 closing balance as of 29 February 2024. A 5,000 payment earlier that same day is already included. Verify 70,000 at 31 March and after rollover. Compare bank statements separately. |
| ☐ OM-17 | Real Unassigned account · Implemented | Give a vault literally named Unassigned 1,000. On a fixture with a 10 charge against a missing vault, verify total cash of 990 and investigate the separate missing reference. |
| ☐ OM-18 | Ambiguous amounts · Partial | Try a statement line containing 50.00, 2.00 and 948.00 and a malformed CSV containing an unquoted thousands separator. No guessed automatic posting is acceptable. Review decimal commas explicitly. Use 0.125 in a supported three-decimal column. Statement import remains beta. |
| ☐ OM-19 | Archive-aware backups · Implemented | Repeat check 10 with two years. Also verify all expected tabs in XLSX. An unreadable year, duplicate ID or missing primary table must stop the affected operation. JSON stores table values, not Sheet formulas or formatting. |
| ☐ OM-20 | Local persistence failure · Implemented | In a disposable browser profile simulate blocked storage or run tests/recovery_browser.py. A failed change from 900 to 999 must leave 900 both on screen and after reload, with a storage warning. |

### Authentication, reporting and release checks

| Check | Change and status | How to verify and what must happen |
| --- | --- | --- |
| ☐ OM-21 | Native callback routing · Device test | On Windows and Android, sign in, deny once, then retry. Verify return to the correct running app. Opening the callback directly with no response must not sign in. |
| ☐ OM-22 | Session protection · Partial | Check that the app resumes when the original device session is valid. Test sign-out and Shared Device Mode. No reusable native token should be left in ordinary WebView storage after migration. Browser-fragment authorization still requires a trusted callback. |
| ☐ OM-23 | Account and workbook ownership · Implemented | While offline create an item under account A. Try another account or workbook B. Confirm that A's change never appears in B's Sheet or queue download. Legacy entries of uncertain ownership must stay isolated. |
| ☐ OM-24 | Apps Script binding · Live test | In a separate bound test project run setupSheets. Match the SHEET_ID property and deployed URL's data to the intended file. Confirm owner-only access. A missing identity or binding must stop access. |
| ☐ OM-25 | Negative real returns · Implemented | Enter monthly expenses 1,000, withdrawal 4%, return 0%, inflation 5% and a 20-year Coast horizon. Expect about 795,989.31. Compare dashboard and Freedom with reserve exclusion on and off. |
| ☐ OM-26 | Investment formulas · Live test | In a test Sheet record a live quote formula. Edit another field, reload and inspect the formula bar. Confirm the trusted formula survives. Arbitrary formula text in a manual price or a missing schema column must stop the write. |
| ☐ OM-27 | Acknowledgement and failure states · Partial | Approve a stale review item and import a supported batch offline. Verify that pending, failed and completed outcomes are distinguishable. Check actual Sheet records after reconnect. Some screens render local edits before acknowledgement. |
| ☐ OM-28 | Future-dated cash · Implemented | Bank 1,000, Card −100 and a future 100 expense. Today's combined balance must remain 900 with no false conservation warning. |
| ☐ OM-29 | Cash versus personal cost · Partial | Pay 1,000 for a shared meal, own share 400, recover 600 this month. Check gross paid 1,000, own share 400, recovered 600, net cash movement −400. Daily budget is an estimate. Bills absent from the ledger cannot be included. |
| ☐ OM-30 | Contrast and keyboard access · Partial | Tab through investment legends and History. Scroll with the keyboard. Repeat in light and dark themes, at 200% zoom and with your screen reader. Confirm legibility and no hidden actions. |
| ☐ OM-31 | New Year boundary · Implemented | Use the clock and timezone commands in TEST_RESULTS.md. Closing eligibility should follow the workbook year. A new calendar year in another timezone must not invalidate the fixture. |
| ☐ OM-32 | Duplicate audit history · Live test | Interrupt a deletion or account rename and then resume. Compare history IDs and raw records. Expect one receipt per completed operation. Check tests/gas_interruptions.js for repeatable timing. |
| ☐ OM-33 | Joint release workflow · Partial | Inspect the main branch run. Confirm the same commit, version, signatures and SHA256SUMS. Unsigned Windows or debug Android builds must be marked as a prerelease. Review generated dependencies separately. |
| ☐ OM-34 | Complete offline update · Live test | With an existing test PWA cached, withhold sheets-api.js in a staging deployment. The broken update must not replace the previous shell. Restore the file, update, restart offline and confirm the displayed version. |
| ☐ OM-35 | Large ledgers · Partial | Use a synthetic workbook near your expected size. Time cold start, refresh, edit and reopen on both target devices. Compare complete ID sets and totals. Stop if truncated, timed out or impractically slow. A 100,000-row in-memory benchmark does not establish a supported device limit. |
| ☐ OM-36 | Release and privacy documentation · Implemented | Compare each requested scope, local storage warning, backup type, build version and update step with the guides. Verify a fresh setup from the extracted source using no maintainer-only files. |

## If you encounter a recovery warning

1. Stop editing on all clients. Preserve the original, a new full copy, the last known good backup and all device-only changes. Keep private files out of public bug reports.
2. For an Apps Script operation with a known recovery plan, use Resume on a copy and check the result against the original by ID. If the operation still appears, stop.
3. For a direct-writer warning, inspect hidden tabs starting with _OMB_Recovery_ on a duplicate workbook. They can contain the original rows from before an interrupted verification. Compare each ID, amount, account, version, opening balance, loan and settlement with the active tabs and Sheet version history. A concurrent sort can leave active rows inconsistent until reconciled.
4. For an interrupted v1.47 direct archive, identify exactly which rows were copied and which balances were already rolled over before attempting a repair. Do not rerun the close blindly, delete a journal to dismiss the banner, or delete recovery tabs from the original.
5. Keep _OMB_Revision intact. After reconciling on the duplicate, preserve a separate copy of recovery evidence before removing resolved recovery tabs from that duplicate. Recheck balances and history there before adopting any replacement workbook. If the evidence is unclear, keep the original untouched and request a data review.

## Sign-off

- [ ] Both in-place upgrades retained the expected Sheet and the privacy cover.
- [ ] Every pending change is reconciled by account, workbook and record ID.
- [ ] Independent Sheet row counts and balances agree on both devices.
- [ ] A separate local restore including archived years succeeded.
- [ ] All applicable rows passed. Any failed, partial or untested release requirement is documented.

Exceptions / evidence ______________________________________________

Verified by ________________________  Date ________________________

# Deployment and in-place upgrades

This release candidate uses the v1.47 workbook layout. Run [the manual checks](OpenMoneybook_1.51.1_Checklist.md) on a copy first. Do not point a test build at your only production workbook.

## 1. Preserve continuity

1. Record the exact workbook ID, Google account, hosting origin, Web OAuth client ID, redirect URI, app IDs and installed versions. Copy the whole spreadsheet including every archived year and hidden tab. Record starting row counts and three balances. Save pending JSON separately on each device.
2. Keep the same signing identities and profiles. An Android debug build generated with a different key may refuse installation over an earlier build. If installation asks to remove the old app, stop. Do not clear WebView storage or uninstall to force an upgrade.
3. Use the same host, path and OAuth project. Review pwa-config.js. It contains the original public Web client ID and Pages fallback. A new fork needs its own registered Google client, origins and HTTPS redirect. Never put a client secret or signing key in source.
4. Coordinate a maintenance window. The updated callback uses an encrypted response format. Old applications may fail to sign in against the new page. Upgrade the callback and all clients together. Keep a matching previous set for rollback.

## 2. Configure and build the web app

In the Google Cloud project enable the Sheets API and Drive API. Configure the consent screen, intended audience and test users. Register the exact web origin and the full HTTPS path ending in /oauth-callback.html for the Web client. The callback path is case sensitive. The web client requests drive.file plus OpenID profile and email scopes. Authorizing a pre-existing Sheet can require the broader spreadsheets scope. Review that request before consenting.

From the project root with Node 22 or later, use a clean output directory.

~~~sh
npm ci --ignore-scripts
node scripts/build_web.js _site candidate
~~~

Publish the contents of _site over HTTPS, including the callback, service worker, vendor directory and icons. Never host the source archive, credentials or private test data. In GitHub Pages select GitHub Actions as the source. The Pages workflow deploys main after its checks. The builder derives the native Pages fallback from GITHUB_REPOSITORY. Custom domains must match the registered redirect. Inspect the generated pwa-config.js before native builds. Where necessary set the existing redirect under Settings, Cloud & Sync.

Verify the callback URL directly. Without a response it should report missing sign-in data. A full login test must start inside the app. Check that no older service worker returns the dashboard in place of the callback.

## 3. Build the native applications

The source uses generated wrappers. The workflow files specify all build commands. Retain package-lock.json. Use the same tested commit for the web app, callback and both installers.

| Platform | Workflow and identity | Required for the upgrade test |
| --- | --- | --- |
| Android | build-android-apk.yml with org.openmoneybook.app, version code 15101 | Provide the original ANDROID_KEYSTORE_BASE64, ANDROID_KEYSTORE_PASSWORD, ANDROID_KEY_ALIAS and ANDROID_KEY_PASSWORD as restricted secrets. Without them the output is a debug APK. Confirm the original signing certificate before installing over the old app. |
| Windows | build-windows.yml with org.openmoneybook.desktop, version 1.51.1 | Use the same publisher, Windows account, install scope and installer family. Provide WINDOWS_PFX_BASE64 and WINDOWS_PFX_PASSWORD for signed installers. Test EXE over EXE and MSI over MSI on separate test profiles. |

Upload the entire extracted source tree including .github/workflows in one commit. Select GitHub Actions as the Pages source. A push to main or a manual run of Verify and release OpenMoneybook on main runs the tests, checks for an unused version, builds Android, Windows and Linux artifacts and, for an unused version only, deploys Pages and publishes a release. Existing tags keep their releases and Pages unchanged. See LINUX.md for the separate OAuth origin. The repository must allow the workflow to write releases and deploy Pages. Standalone installer runs only build artifacts.

The release job publishes a prerelease if Android uses a debug key or the Windows signing certificate is absent. These files are for testing only. With signing configured it publishes a regular release automatically. Use a staging repository or branch and manual installer workflows to qualify updates first. Never replace an existing Android signing key to resolve a failed upgrade. An older debug build signed by a missing temporary key cannot be upgraded in place with a different key.

The Windows EXE detects an older compatible NSIS installation and skips the uninstall choice. Keep the same installation directory. If an MSI installation is detected use the MSI instead. Windows Installer may replace old program files during an MSI upgrade. Test both paths independently and keep local data and user profiles intact.

Use OpenMoneybook-v1.51.1-Source.zip from Assets for the flat archive. GitHub's automatic source downloads follow the release tag. Replacing an installer under an older tag can leave those downloads pointing at earlier code. This workflow keeps existing tags unchanged and skips automatic builds and deployment for an already tagged version. Use a new patch version for each change, including fixes. Keep Code.gs, the Index.html fallback, pwa-config.js, sw.js, package metadata, fallbacks, documentation and version assertions consistent. Verify checksums after downloading.

## 4. Understand reconnect behavior

A normal update should reopen the same Sheet. A valid saved session can be reused. When Google requires interaction, use Reconnect Google Sheets and choose the original account if prompted. Granting access and picking the database are separate steps. A device that has lost both its old local link and any protected copy cannot infer the previous Sheet. Link the recorded ID explicitly. Do not create an empty replacement.

The first upgrade can retain v1.47 data still on the device. Protected storage can only restore a backup it has already saved. Check the device warning if the protected store is unavailable. Android secure persistence requires API 23 or newer. If Android terminates the app during the browser round trip, start the login again. On Windows permit the browser's local callback to the running app when prompted. Never paste OAuth fragments into a support message.

## 5. Apps Script alternative

Use a separate workbook to test Apps Script. In the intended Sheet open Extensions and Apps Script, copy Code.gs and Index.html, and set appsscript.json to the supplied manifest. Set the project timezone as needed. Run setupSheets from that bound project. Verify the SHEET_ID script property against the open Sheet. Deploy the web app as yourself with access only for yourself. Use Manage deployments to retain the URL on update. This path uses the Apps Script permissions in the manifest and its own lock. It does not use the native callback.

## 6. Stop and recover

If a balance, Sheet ID, account, archive year or pending count differs unexpectedly, stop all writers. Save independent copies before making repairs. Preserve hidden recovery tabs, local profiles and the existing Sheet. Compare records by ID and version against the backup and version history. Run the matching recovery procedure in the checklist. Reverting the UI alone does not undo a workbook mutation. Never run old and new writers concurrently.

## Compatibility and updates

Google Picker is optional for the browser and installed web app. Enable the Google Picker API in the OAuth project and set PICKER_API_KEY in pwa-config.js to a browser key restricted to the deployment origin and Picker API. Without a key, use URL or ID. Native installations use URL or ID. Broader existing-sheet access requires explicit consent and covers all spreadsheets. Unlink resets this app's scope preference. Review prior grants in your Google account separately.

Reordered or differently spaced headers can be migrated to a separate file. Drive copy permission and room for the new file are required. The migration can add blank UpdatedAt or ContractualEMI columns. It never infers missing amounts. It checks the nine active tabs. Check archived tabs, formulas, linked Apps Script projects, triggers, sharing and any custom columns independently. If Drive refuses copying, the original remains untouched. Check Drive for a partial copy before retrying. Pending records must be reconciled first.

The update panel checks the latest stable GitHub release on startup or foreground return with a 24-hour cache. Manual checks bypass the cache. Only matching uploaded assets are offered. A prerelease may be newer than the last stable version. Windows identifies standard EXE installs via the adjacent uninstaller and standard MSI installs by installation location. A custom path may need manual selection. Always match the previous installer family.

Native builds use npm run build:www to retire the older native service worker. Close all windows and reopen once if an old interface remains on first launch. Do not clear app storage. For web deployments build _site, since www is reserved for native packaging.

## v1.51.1 Google renewal setup

The original web client and callback remain the default. Existing sign-in still works with that configuration, subject to Google consent and expiry. Native renewal requires separate OAuth registrations. These build options are off until configured. Use the same Google Cloud project to keep existing file permissions wherever possible.

| Platform | Before building | What to verify |
|---|---|---|
| Windows | Create a Desktop OAuth client. Set the repository Actions variable `OMB_WINDOWS_CLIENT_ID` to its public client ID. The Rust wrapper and bundled web assets read the same variable during the build. | Reconnect once after token expiry. The system browser should return to a temporary loopback port. Verify that Credential Manager can save the refresh token and that a second launch can renew silently. If the Google client requires a client secret, the current implementation reads `OMB_DESKTOP_CLIENT_SECRET` from the user's Windows environment at runtime. Never commit secrets or include them in published files. Qualify this flow on a clean machine before distribution. |
| Android | Register an Android OAuth client for `org.openmoneybook.app` with the SHA-1 fingerprint of the certificate actually signing the APK. Set Actions variable `OMB_ANDROID_AUTH` to `true`. | On a device with Google Play services, grant access and let the token expire. Verify renewal, cancellation and selecting the original account. Test and release certificates require separate registrations. |
| Web / installed PWA | Keep the web OAuth origin and redirect URI registered. | Check reconnect after cookies expire or browser interaction is required. |
| Apps Script | Use the original deployment identity and workbook. | Confirm Apps Script authorization separately. |

For local builds export the same variables before building www and running the corresponding wrapper injector. A custom web client override or Shared Device Mode uses the standard interactive path. A revoked grant, consent policy, missing credential or account change can still require sign-in. A timed retry runs while the app is open in the foreground. A suspended app cannot promise immediate delivery. Check the Sheet before relying on balances.

### Workflow layout

On main the release workflow calls CI and the platform workflows. Separate entries are reusable jobs with manual triggers. They allow independent diagnostic builds. The normal main push runs the common test matrix in CI. Manual platform builds keep their checks. This ZIP contains six workflows. Extracting over an old checkout does not remove obsolete workflows. Compare the existing directory against the package before committing. A release with signing configured can publish automatically. Qualify the candidate in a test repository first.

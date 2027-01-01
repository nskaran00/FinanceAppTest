# Where OpenMoneybook keeps data

A local ledger lives in the browser or app profile. In connected mode the ledger is on the selected Google Sheet. Apps Script runs in the owner's project. Direct clients use Google's APIs. Operational metadata may also appear in Config, History, annual archives and hidden revision or recovery tabs.

## On this device

- The app can retain a snapshot, spreadsheet ID and title, user email, settings, ownership markers and a privacy-cover hint. The privacy cover is a display control. It does not encrypt the ledger or its local copies.
- Pending, failed and reviewed changes can include previous and submitted values. They are stored in IndexedDB or browser storage. They can survive sign-out, clearing the read cache and changing workbooks. Older unbound entries stay isolated. Preserve the device until you reconcile them. Uninstalling, deleting site data, running out of space or losing a device may destroy local-only data.
- Shared Device Mode suppresses the normal read cache and native session persistence. It does not erase offline work, all local metadata or downloaded files. A shared computer needs separate operating system or browser profiles.
- Web sign-in may use session storage. Native sessions use protected device stores where available. An installed update can keep the original link when a token has expired. An account chooser, login or consent may still be needed.
- The Android widget may retain a local summary. Locking requests masking. Verify it on the launcher you use. Statement parsing runs on device. Optional speech input depends on the browser or operating system and may use its provider's services.

## Network and exports

Google receives authorization and workbook requests. A newly created workbook normally uses drive.file. Linking existing files can require broader spreadsheet permission. The app may contact the web host, public library and font providers, GitHub for update metadata, and Google for chart or price-related resources. Third parties may receive standard connection information. This source adds no financial telemetry backend.

Both JSON formats, downloaded reports, spreadsheets, exported PIN verifiers and ledger history are sensitive. Keep them private. Never attach them to public issues. To remove data, reconcile queued entries, verify independent backups, sign out, unlink and remove the relevant local profile, downloads and Google files as intended. Check provider retention separately.

Optional native authorization uses Windows Credential Manager for a Google refresh token or Google Play services on Android. Local sign-out pauses automatic reconnection. For a lost device revoke access through the Google account. The PIN cover and Google authorization are separate controls.

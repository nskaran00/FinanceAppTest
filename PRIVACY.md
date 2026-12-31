# Privacy Policy & Data Disclosure

## 1. Zero-Server Personal Ownership
OpenMoneybook runs 100% inside your browser and your own Google Apps Script deployment.
- **No developer server:** Zero transactions, balances, loans, goals, or personal notes are ever sent to or stored by the project authors.
- **Full ownership:** Every record resides exclusively in your private Google Sheet inside your own Google Drive.

## 2. External Network Requests
When you open the web app, your browser makes requests only to:
1. **Your own Google Apps Script Web App & Google Sheet** (reading/writing your data under `@OnlyCurrentDoc`).
2. **Public CDNs** for static UI/export libraries (`Chart.js`, `jsPDF`, `jsPDF-AutoTable`, `SheetJS`, `PDF.js`, `Font Awesome`, and `Google Fonts`).
3. **Google Sheets `GOOGLEFINANCE()`** (executed by Google's servers inside your spreadsheet when you track stock/ETF tickers or foreign currencies).

4. **GitHub Releases**. The app checks the public release endpoint for nskaran00/FinanceAppTest on startup or resume, with a daily cache. The request omits cookies, referrer and financial records. GitHub receives normal network metadata including IP address. Following a release link opens GitHub in your browser.

## 3. Local Browser Storage
- When **Privacy Screen (PBKDF2 PIN Lock)** is disabled, the app caches the latest synced snapshot in `localStorage` for instant startup and stores UI preferences (sidebar pin, edge-snapped button positions).
- The privacy cover hides the dashboard. It does not encrypt local storage. Shared Device Mode clears the cached snapshot on lock.
- The recovery link exposes the linked workbook URL to anyone with device access. Google sharing rules determine who can open or edit the Sheet. Keep the Sheet restricted to trusted users. Changing Config affects all devices after synchronization.

## 4. Educational Disclaimer
OpenMoneybook is an educational personal tracking and modeling tool—not certified financial, investment, tax, or legal advice.

## 5. Voice Entry (`SpeechRecognition` API)
- Optional Voice Dictation uses your browser's built-in `SpeechRecognition` API. Depending on your browser and operating system (for example, Chrome or Safari), voice audio may be processed by the browser vendor's remote speech-to-text service rather than purely on-device. If you prefer strictly offline entry, type or paste into the transcript box instead of using the microphone.

## Shared Device Mode & Local Cache Control
- Enable **Shared Device Mode** in Settings to prevent storing synced Sheet state in browser `localStorage`, or click **Clear Local Cache** at any time to wipe cached data on the current device.


## PWA, Android APK & Offline Outbox Storage (v1.47)
- **Direct Browser-to-Google Communication**: In PWA and Android APK modes, your device communicates directly with Google Identity Services (`accounts.google.com`), Google Sheets API (`sheets.googleapis.com`), and Google Drive API (`www.googleapis.com`). No OpenMoneybook server or third-party proxy ever sees your tokens or ledger data.
- **OAuth Scopes Requested**: `spreadsheets` (to read/write your linked Google Sheet), `drive.file` (to locate or create your ledger spreadsheet), and `openid email profile` (to display your signed-in account in Settings).
- **Local Device Storage**: Offline pending edits are stored locally in browser IndexedDB (`OpenMoneybookOfflineDB`) with a `localStorage` fallback until synced. Your Google OAuth Client ID and linked Spreadsheet ID are stored locally on your device. Clearing the read cache preserves pending operations and the workbook link. Unbound legacy operations remain isolated on the device.
- **Android Home Screen Widget**: Displays only your current month's spent total and liquid cash summary stored in private Android `SharedPreferences`. Whenever **Privacy Screen Lock** or **Privacy Masking** is active, widget balances are automatically redacted to `••••••`, and quick-add deep links require unlocking before opening entry forms.

## Local Caching & OAuth Token Retention (v1.47)

- **Offline Cache & Outbox**: When connected to Google Sheets in PWA, Android, or Windows Desktop mode, OpenMoneybook caches your active ledger snapshot and any pending offline edits locally in your browser/WebView (`localStorage` and IndexedDB) so the app works offline without losing edits.
- **OAuth Access Tokens**: Short-lived Google OAuth access tokens (~1 hour lifetime) are held locally in browser/WebView storage so reopening the installed app does not repeatedly prompt for sign-in while the token is valid. Tokens are automatically cleared on expiry, sign-out, or unlink.
- **Privacy Screen Lock & Android Widgets**: Locking the app immediately masks on-screen balances and pushes a redacted snapshot (`••••••`) to Android home-screen widgets. In Shared Device Mode, locking also purges the cached ledger snapshot.

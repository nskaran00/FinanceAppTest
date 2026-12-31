# OpenMoneybook — Multi-Device Installable App (PWA) & Auto-Update Guide

This guide explains **how OpenMoneybook works as an installable Android, iOS, and Desktop app with zero-touch automatic updates from GitHub**, and walks you through every one-time setup step to activate it.

## 1. How Everything Works Under the Hood

OpenMoneybook v1.43 runs in **Dual-Mode Hybrid Architecture** using the exact same repository:

1. **Google Apps Script Mode (Legacy / Container-Bound)**
   - If you deploy `Code.gs` + `Index.html` inside a Google Sheet, `Index.html` detects Google’s native `google.script.run` runtime and operates identically to v1.36 with zero extra network calls.
2. **Installable Mobile & Desktop PWA Mode (GitHub Pages — Recommended for Distribution)**
   - When served from **GitHub Pages** (`https://<your-username>.github.io/<repo-name>/`), `Index.html` is published as `index.html` alongside `manifest.json`, `sw.js`, `pwa-config.js`, `sheets-api.js`, and `icons/`.
   - **Privacy-First Storage (₹0 Server Cost):** There is no central server or third-party database. Each user signs in with their own Google account via Google Identity Services (OAuth 2.0). `sheets-api.js` creates (or links) an `"OpenMoneybook Ledger"` Google Sheet inside **that user’s own Google Drive** and translates every app action (`insertRecord`, `updateRecord`, `createSplitWithOptionalTransaction`, `recordSplitSettlement`, `archiveTransactionsBeforeYear`, etc.) directly into **Google Sheets API v4** calls through a drop-in `window.google.script.run` bridge.
   - **Installability on Android, iOS & Desktop:**
     - `manifest.json` declares `"display": "standalone"` with 192px, 512px, and maskable 512px icons.
     - On **Android (Chrome/Edge)** and **Desktop (Chrome/Edge)**, the browser fires `beforeinstallprompt` and displays the **Install App** button in the top header and Settings.
     - On **iOS / iPadOS (Safari)**, the Apple standalone meta tags + `apple-touch-icon` let users tap **Share → Add to Home Screen** to launch OpenMoneybook full-screen without Safari’s address bar.
   - **Zero-Touch Automatic Updates When You Push to GitHub:**
     - Every time you push a commit to `main` (from your laptop or from Google Antigravity Web), `.github/workflows/deploy-pages.yml` automatically:
       1. Verifies syntax for `Code.gs`, `pwa-config.js`, `sheets-api.js`, `sw.js`, and `pin_sri.sh`.
       2. Runs the full automated test suite across **3 timezones** (`UTC`, `America/Los_Angeles`, `Asia/Kolkata`). If any test fails, deployment is aborted so users never receive broken code.
       3. Stamps `sw.js` with the unique 8-character Git commit SHA (`__BUILD_SHA__`) and deploys the bundle to GitHub Pages.
     - The next time any installed Android, iOS, or Desktop user opens OpenMoneybook (or every 30 minutes while open), the Service Worker downloads the new build in the background and displays an in-app **"A new version of OpenMoneybook is ready — Update Now"** banner. One tap activates the new version immediately.

## 2. One-Time Activation Checklist (10 Minutes Total)

### Step 1: Upload / Push v1.43 to Your GitHub Repository
Push all files from `OpenMoneybook_v1.43_Final.zip` to your repository’s `main` branch, keeping the exact folder structure (`.github/workflows/deploy-pages.yml`, `Index.html`, `Code.gs`, `manifest.json`, `sw.js`, `pwa-config.js`, `sheets-api.js`, `icons/`, `AGENTS.md`, `tests/`).

### Step 2: Enable GitHub Pages (GitHub Actions Source)
1. Open your repository on GitHub → **Settings** → **Pages** (left sidebar).
2. Under **Build and deployment → Source**, select **GitHub Actions**.
3. Go to the **Actions** tab → click **Deploy OpenMoneybook PWA to GitHub Pages** → click **Run workflow** (or push any commit to `main`).
4. Wait ~1 minute for the green checkmark. Your live HTTPS app URL will appear at the top, e.g.:
   `https://<your-username>.github.io/<your-repo-name>/`

### Step 3: Create a Free Google Cloud OAuth Client ID
This allows users to sign in with Google and read/write **their own** Google Sheet directly from the installed app:
1. Go to [Google Cloud Console](https://console.cloud.google.com/) and create a new project (e.g., `OpenMoneybook`).
2. In the left menu, go to **APIs & Services → Library**, search for and **Enable** both:
   - **Google Sheets API**
   - **Google Drive API**
3. Go to **APIs & Services → OAuth consent screen** (or **Google Auth Platform → Branding / Audience**):
   - Choose **External** user type.
   - Enter App name (`OpenMoneybook`), User support email, and Developer contact email.
   - Under **Data Access / Scopes**, add:
     - `https://www.googleapis.com/auth/spreadsheets`
     - `https://www.googleapis.com/auth/drive.file`
     - `openid`, `email`, `profile`
   - While in **Testing** mode, add your own Gmail address (and any friends/testers, up to 100 test users) under **Test users**.
4. Go to **APIs & Services → Credentials → + Create Credentials → OAuth client ID**:
   - Application type: **Web application**
   - Name: `OpenMoneybook PWA`
   - **Authorized JavaScript origins**: add your GitHub Pages origin **without** a trailing slash or repo path, e.g.:
     `https://<your-username>.github.io`
   - Click **Create** and copy the **Client ID** (`...apps.googleusercontent.com`). *(You do NOT need the Client Secret—never put a Client Secret in browser code.)*

### Step 4: Paste the Client ID into `pwa-config.js` and Push
1. Open `pwa-config.js` in your GitHub repo.
2. Paste your Client ID into `GOOGLE_CLIENT_ID`:
   ```js
   GOOGLE_CLIENT_ID: "YOUR-CLIENT-ID.apps.googleusercontent.com",
   ```
3. Commit and push to `main`. GitHub Actions will automatically verify and redeploy your live PWA!

### Step 5: Install on Android, iOS, and Desktop
- **Android (Chrome / Edge):** Open your GitHub Pages URL → tap **Install App** in the top header (or Chrome menu → **Install app**).
- **iPhone / iPad (Safari):** Open your GitHub Pages URL in Safari → tap the **Share** button → **Add to Home Screen** → **Add**.
- **Windows / macOS / Linux (Chrome / Edge):** Click the **Install App** button in the header or the install icon in the address bar.
- **First Sign-In:** Open the installed app → click the top status pill (or go to **Settings → Mobile App (PWA) & Google Sheets Sync**) → click **Connect Google Sheets**.
  - **New users:** OpenMoneybook automatically creates a private `"OpenMoneybook Ledger"` Google Sheet in their Drive with all 9 sheets pre-formatted.
  - **Existing Apps Script users:** Paste your existing Google Sheet URL or ID into **Link Existing OpenMoneybook Google Sheet** and tap **Link Sheet** to continue with all your existing data!

### Step 6: Going Public Beyond 100 Users (Free Google OAuth Verification)
- While your Google Cloud OAuth app is in **Testing** mode, up to **100 test users** can sign in immediately with zero review wait.
- When you are ready to open OpenMoneybook publicly to unlimited users worldwide, switch the OAuth Consent Screen status to **In production** and submit Google’s free **OAuth App Verification** (provide your GitHub Pages URL, `PRIVACY.md` link, and a short screen recording showing sign-in and sheet creation). Because OpenMoneybook uses `drive.file` and `spreadsheets` (no restricted Drive full-access scopes), **no paid security audit is required**.

## 3. Daily Workflow: Improving Code Directly via Google Antigravity Web

1. Sign in at `https://antigravity.google.com` with your **personal Google Account**.
2. Click **New Project** next to **Projects** → under **Resources**, attach your **GitHub** `OpenMoneybook` repository.
3. Install the **GitHub** plugin under **Plugins → Marketplace** if you want Antigravity to open Pull Requests automatically.
4. Antigravity automatically reads `AGENTS.md` in your repo root so it follows all OpenMoneybook branding, schema, security, and 3-timezone test rules.
5. Make edits, test them in Antigravity’s terminal (`node tests/run_tests.js`), inspect diffs in **Review Changes**, and click **Commit & Push**.
6. GitHub Actions automatically tests and deploys the new version to GitHub Pages, and every installed Android, iOS, and Desktop user receives the **"Update Now"** notification automatically!


## 4. Building an Android `.apk` with Native Home Screen Widgets Automatically on GitHub

You never need to install Android Studio or build `.apk` files manually. OpenMoneybook v1.43 includes Capacitor (`package.json`, `capacitor.config.json`), the native Kotlin Home Screen Widget (`android-widget/`), and the automated `.github/workflows/build-android-apk.yml` workflow.

### How to Generate Your `.apk` in 2 Clicks (Debug-Signed — Ready Immediately)
1. Push v1.43 to your GitHub repo (`main` branch).
2. In GitHub, open the **Actions** tab → click **Build OpenMoneybook Android APK (with Home Screen Widget)** → click **Run workflow**.
3. Wait ~3–4 minutes while GitHub’s Ubuntu runner runs all 319 automated tests, installs Capacitor, injects the native Kotlin Home Screen Widget (`OpenMoneybookWidgetProvider.kt`) + deep-link buttons (`+ Expense`, `+ Income`, `+ Split`), and compiles the `.apk`.
4. Scroll to the bottom of the completed workflow run under **Artifacts** and download **`OpenMoneybook-Android-APK`** (`OpenMoneybook-Android.apk`).

### How to Publish Versioned Release `.apk` Files Automatically on GitHub Releases
Whenever you want to ship a new version to Android users automatically:
1. Create a Git tag and push it (or click **Releases → Draft a new release** on GitHub and create tag `v1.43`).
2. `.github/workflows/build-android-apk.yml` triggers automatically on any `v*` tag, builds the `.apk`, and attaches `OpenMoneybook-Android.apk` straight to that GitHub Release!

### Optional: Use Your Own Release Signing Key (Recommended for Seamless In-Place APK Upgrades)
Without a signing keystore, GitHub builds a debug-signed `.apk`. To ensure Android lets users upgrade from `v1.43` → `v1.43` without uninstalling first:
1. Generate a one-time keystore on any PC with Java installed:
   ```bash
   keytool -genkey -v -keystore openmoneybook-release.keystore -alias openmoneybook -keyalg RSA -keysize 2048 -validity 10000
   ```
2. Base64-encode the keystore: `base64 -w 0 openmoneybook-release.keystore`
3. In your GitHub repo → **Settings → Secrets and variables → Actions → New repository secret**, add 4 secrets:
   - `ANDROID_KEYSTORE_BASE64` (the base64 string)
   - `ANDROID_KEYSTORE_PASSWORD`
   - `ANDROID_KEY_ALIAS` (`openmoneybook`)
   - `ANDROID_KEY_PASSWORD`
4. The workflow automatically detects those secrets and produces a production release-signed `.apk`!

### Adding the Native Widget on Android
After installing `OpenMoneybook-Android.apk`, long-press your Android Home Screen → **Widgets** → **OpenMoneybook** → drag **OpenMoneybook Quick Summary (4×2)** onto your home screen. It displays your live Monthly Spent & Liquid Balance and lets you tap **`+ Expense`**, **`+ Income`**, or **`+ Split`** to jump straight into that entry modal!


## Android APK OAuth Setup & Least-Privilege Permissions (v1.43)
- **Strict `drive.file` Scope by Default**: New sign-ins only request `https://www.googleapis.com/auth/drive.file`, restricting access exclusively to Sheets created by OpenMoneybook (never your unrelated Google Drive files).
- **Linking an Existing Apps Script Sheet**: If you want to connect a pre-existing OpenMoneybook Google Sheet created via Apps Script, paste its URL in **Settings -> Cloud & Sync** and click **Authorize Existing Sheet** when prompted.
- **Android APK Sign-In (`oauth-callback.html`)**: Add `https://<your-github-username>.github.io/<your-repo>/oauth-callback.html` under **Authorized redirect URIs** in your Google Cloud Web OAuth Client ID. The Android APK opens Google Sign-In in Chrome and redirects safely back to `openmoneybook://oauth`.
- **Dual Android Home Screen Widgets**: Both the **4x2 Financial Summary Widget** and the **4x1 Quick-Add Bar Widget** (`- Expense`, `+ Income`, `Transfer`, `Voice`) are bundled automatically in `OpenMoneybook-v1.43-Android.apk`.

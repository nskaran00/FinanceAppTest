/*
 * OpenMoneybook — PWA & Android APK Configuration (Single Source of Truth)
 * ------------------------------------------------------------------------
 * 1. Create a free Google Cloud Project at https://console.cloud.google.com/
 * 2. Enable "Google Sheets API" and "Google Drive API".
 * 3. Configure the OAuth Consent Screen (External) with least-privilege scope:
 *      - https://www.googleapis.com/auth/drive.file
 *      - openid, email, profile
 *    (Optional: add https://www.googleapis.com/auth/spreadsheets only if you
 *     choose the opt-in Legacy Sheet link for a pre-existing Apps Script Sheet.)
 * 4. Create an OAuth 2.0 Client ID (Application type: "Web application").
 *    - Authorized JavaScript origins: https://<your-github-username>.github.io
 *    - Authorized redirect URIs (for Android APK):
 *      https://<your-github-username>.github.io/<your-repo-name>/oauth-callback.html
 * 5. Paste the generated Client ID below (never put a Client Secret in browser code).
 */
window.OPENMONEYBOOK_PWA_CONFIG = {
  GOOGLE_CLIENT_ID: "595930774745-blki3grt3h54mlptttslnlbpc986k0no.apps.googleusercontent.com",
  GOOGLE_API_KEY: "",
  OAUTH_REDIRECT_URI: "",
  DEFAULT_SPREADSHEET_NAME: "OpenMoneybook Ledger",
  SCOPES: "https://www.googleapis.com/auth/drive.file openid email profile",
  LEGACY_SHEETS_SCOPE: "https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive.file openid email profile",
  APP_VERSION: "1.42"
};

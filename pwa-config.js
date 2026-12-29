/*
 * OpenMoneybook — PWA Configuration (Single Source of Truth for GitHub Pages / Static Hosting)
 * --------------------------------------------------------------------------------------------
 * HOW TO ACTIVATE GOOGLE SHEETS SYNC FOR ALL ANDROID, iOS, AND DESKTOP USERS:
 * 1. Create a free Google Cloud Project at https://console.cloud.google.com/
 * 2. Enable "Google Sheets API" and "Google Drive API".
 * 3. Configure the OAuth Consent Screen (External) with scopes:
 *      - https://www.googleapis.com/auth/spreadsheets
 *      - https://www.googleapis.com/auth/drive.file
 *      - openid, email, profile
 * 4. Create an OAuth 2.0 Client ID (Application type: "Web application").
 *    Add your GitHub Pages origin under "Authorized JavaScript origins", e.g.:
 *      https://<your-github-username>.github.io
 * 5. Paste the generated Client ID below (looks like "1234567890-abc...apps.googleusercontent.com"),
 *    commit, and push to your `main` branch. GitHub Actions automatically tests & deploys!
 *
 * SECURITY NOTE: OAuth Web Client IDs are public browser identifiers (NOT secrets).
 * They are locked to your Authorized JavaScript Origin and cannot access anyone's data.
 * Never put a Client Secret in browser code.
 */
window.OPENMONEYBOOK_PWA_CONFIG = {
  GOOGLE_CLIENT_ID: "595930774745-blki3grt3h54mlptttslnlbpc986k0no.apps.googleusercontent.com",
  DEFAULT_SPREADSHEET_NAME: "OpenMoneybook Ledger",
  SCOPES: "https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive.file openid email profile",
  APP_VERSION: "1.38"
};

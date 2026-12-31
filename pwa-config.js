/*
 * OpenMoneybook PWA & Native Desktop/Mobile Configuration (v1.44)
 * -------------------------------------------------------------------------
 * Pre-configured with your Google Cloud OAuth 2.0 Web Client ID and GitHub
 * Pages OAuth callback URI so Web, PWA, Android APK, and Windows Desktop
 * connect seamlessly out of the box without manual Settings overrides.
 */
window.OPENMONEYBOOK_PWA_CONFIG = {
  GOOGLE_CLIENT_ID: '595930774745-blki3grt3h54mlptttslnlbpc986k0no.apps.googleusercontent.com',
  OAUTH_REDIRECT_URI: 'https://nskaran00.github.io/FinanceAppTest/oauth-callback.html',
  DEFAULT_SPREADSHEET_NAME: 'OpenMoneybook Ledger',
  // Privacy-first default scope: restricted to OpenMoneybook-created files only.
  // Existing-sheet access (spreadsheets scope) is requested only when linking a pre-existing Sheet.
  SCOPES: 'https://www.googleapis.com/auth/drive.file openid email profile',
  LEGACY_SHEETS_SCOPE: 'https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive.file openid email profile',
  APP_VERSION: '1.44'
};

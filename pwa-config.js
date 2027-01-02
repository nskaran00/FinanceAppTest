/*
 * OpenMoneybook PWA & Native Desktop/Mobile Configuration (v1.51.1)
 * -------------------------------------------------------------------------
 * Pre-configured with your Google Cloud OAuth 2.0 Web Client ID.
 * On web hosts/forks, OAUTH_REDIRECT_URI automatically resolves to the current
 * origin + base path; native Capacitor/Tauri shells use the HTTPS Pages fallback.
 */
(function () {
  var fallbackRedirect = 'https://nskaran00.github.io/FinanceAppTest/oauth-callback.html';
  var resolvedRedirect = fallbackRedirect;
  try {
    if (typeof window !== 'undefined' && window.location && /^https?:$/.test(window.location.protocol) &&
        window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1' &&
        !window.Capacitor && !window.__TAURI__ && !window.__TAURI_INTERNALS__) {
      var basePath = window.location.pathname.replace(/\/[^\/]*$/, '/');
      resolvedRedirect = window.location.origin + basePath + 'oauth-callback.html';
    }
  } catch (e) {}
  window.OPENMONEYBOOK_PWA_CONFIG = {
    // Optional browser Picker key restricted to this HTTPS origin and Google Picker.
    PICKER_API_KEY: '',
    GOOGLE_CLIENT_ID: '595930774745-blki3grt3h54mlptttslnlbpc986k0no.apps.googleusercontent.com',
    OAUTH_REDIRECT_URI: resolvedRedirect,
    DEFAULT_SPREADSHEET_NAME: 'OpenMoneybook Ledger',
    // Privacy-first default scope: restricted to OpenMoneybook-created files only.
    // Existing-sheet access (spreadsheets scope) is requested only when linking a pre-existing Sheet.
    SCOPES: 'https://www.googleapis.com/auth/drive.file openid email profile',
    LEGACY_SHEETS_SCOPE: 'https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive.file openid email profile',
    WINDOWS_DESKTOP_CLIENT_ID: '',
    ANDROID_NATIVE_AUTH: false,
    APP_VERSION: '1.51.1'
  };
})();

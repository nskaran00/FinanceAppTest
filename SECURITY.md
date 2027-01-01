# Security policy for OpenMoneybook v1.49.0

## Scope and access

The personal Sheet and device account are the access boundaries. Keep the Sheet private. In Apps Script select **Execute as me** and **Only myself**. The manifest requests spreadsheets and userinfo.email. The default STRICT_REQUIRE_ACTIVE_EMAIL setting blocks missing identity. Use a separate copy for testing. Avoid simultaneous writes from Apps Script, direct clients and manual Sheet editors.

The privacy screen uses PBKDF2 with a per-user salt. It covers the interface. A person who controls the device, browser storage or Sheet can read or change records. Keep device encryption and a screen lock enabled. Do not use a shared browser profile for sensitive finances. The app is single-user.

## Google sign-in

Use a Web client ID and an HTTPS redirect under your control. No client secret belongs in the app. The web session uses Google Identity Services. The native callback currently receives a short-lived bearer token in a browser fragment. The callback removes the fragment from history and sends an encrypted response bound to the initiating session to Android or the Windows loopback listener. An interrupted or discarded app may require restarting sign-in. Protect the hosted page and its origin. Any script running on the callback page or compromised client can access sensitive information. A code flow with PKCE and renewal remains future work.

On supported private devices the Android plugin encrypts the connection using an Android Keystore key. The Windows wrapper uses Credential Manager. Credentials are still available to the running application. Check for storage warnings and sign out before handing over a device. Shared mode disables session persistence, with limitations described in PRIVACY.md.

## Writes, dependencies and releases

- Changes are bound to the linked workbook and account. Unknown ownership is quarantined. Do not manually transfer a queue between accounts.
- Before changing columns or resolving an incomplete operation, duplicate the entire Sheet. Preserve hidden recovery copies until reconciled. Treat exported files, pending JSON and spreadsheet formulas as sensitive. Restore only trusted files to an isolated profile.
- All 6 external CDN libraries in the source HTML carry Subresource Integrity attributes. The hosted build bundles Chart.js, icons and Inter from the lockfile. Google scripts, optional network resources and the PDF worker have separate trust implications. Do not process untrusted PDFs without a separate review of the parser and dependencies. Inline handlers remain in the existing UI.
- Native signing credentials belong in restricted CI secrets. Review the complete dependency tree and inspect signatures and checksums before publishing. The workflows do not certify a reproducible build. Keep generated installers out of version control.

## Reporting

Use a private security report to the project maintainer. Include the version, operating system, reproduction with invented values and expected behavior. Omit live workbook IDs, access tokens, credentials, transaction records and personal backups.

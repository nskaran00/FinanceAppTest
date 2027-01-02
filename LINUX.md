# OpenMoneybook 1.51.1 on Linux

Choose one format. All five contain the same local web bundle, Python 3 launcher and desktop menu entry. They use an installed graphical browser. Chromium-family browsers open a separate app window when detected. Other browsers may open a tab. These packages contain no bundled browser or independent native Linux rendering engine.

Use a supported Python 3 installation (3.8 or newer), a graphical browser and a desktop session. The user installer also needs sh, awk, tail, tar and gzip. Run as the desktop user except for the system package commands below. Do not mix installation methods.

| Environment | Command in the download directory |
|---|---|
| Debian, Ubuntu, Mint, Lubuntu, Pop!_OS | `sudo apt install ./OpenMoneybook-v1.51.1-Linux.deb` |
| Arch, EndeavourOS, Manjaro | `sudo pacman -U ./OpenMoneybook-v1.51.1-Linux.pkg.tar.zst` |
| Fedora and compatible desktops | `sudo dnf install ./OpenMoneybook-v1.51.1-Linux.rpm` |
| Other conventional desktops | `sh OpenMoneybook-v1.51.1-Linux.run` |
| Portable use | Extract the tar.gz into a separate directory and run `./bin/openmoneybook` there. Keep bin and share together. |

The .run installer uses ~/.local/bin and ~/.local/share. It needs no root permissions. After installation search for OpenMoneybook in the application menu. If the menu needs refreshing, run ~/.local/bin/openmoneybook. For distributions with restricted home execution or immutable desktops check the local policy first. Sandboxed browsers must permit access to loopback.

## Connection and storage

The launcher serves static files at http://127.0.0.1:47851/ only. The server exits after 30 minutes without requests. An open window normally sends a heartbeat every minute. Relaunch from the menu if the browser suspended it. If the port is busy, stop the conflicting process. Never point the app at an untrusted process. The browser profile holds local data, PIN state, preferences and pending work. Keep the same browser and profile. Changing profiles, deleting browser storage or switching between localhost and 127.0.0.1 can leave previous data inaccessible.

Local mode works without Google. For Google sync, the OAuth web client owner must register the exact JavaScript origin http://127.0.0.1:47851 in the Google Cloud project with Sheets and Drive APIs enabled. Use a web client ID in Cloud & Sync if the packaged ID does not permit that origin. Never distribute a client secret. Reconnect the original account and check the Sheet ID before editing. Linux uses web sign-in, so user interaction may be requested again. The Android and Windows vaults do not apply.

## Upgrade and removal

Export ledger and pending backups first. Close the UI, stop the launcher or log out, then repeat the same installation command. Keep the same desktop and browser profile. Reopen About, confirm version and check the original workbook and pending count. Accept a web refresh only after preserving work. System package users should use their package manager for removal. For a user installation remove only ~/.local/bin/openmoneybook, ~/.local/share/openmoneybook, ~/.local/share/applications/openmoneybook.desktop and ~/.local/share/icons/hicolor/512x512/apps/openmoneybook.png. This leaves the browser profile intact.

## Build and test

After npm ci, run bash scripts/linux/build.sh dist, bash scripts/linux/rpm.sh dist and bash scripts/linux/test.sh dist. The Linux workflow installs the packaging tools and Chromium. On upgrades from 1.51.0 stop the existing launcher first. Reopen once if an older cached page appears while its service worker retires. Keep browser site data intact to preserve the pending queue.

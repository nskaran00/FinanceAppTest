#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
v=$(node -p 'require("./package.json").version')
out=$(realpath -m "${1:-dist}")
mkdir -p "$out"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
prefix="$tmp/pkg/usr"
OMB_LINUX_BUILD=1 node scripts/build_web.js "$prefix/share/openmoneybook/web" "${GITHUB_SHA:-$v}"
echo Portable > "$prefix/share/openmoneybook/package"
install -Dm644 LICENSE "$prefix/share/openmoneybook/LICENSE"
install -Dm755 scripts/linux/openmoneybook "$prefix/bin/openmoneybook"
install -Dm644 icons/icon-512.png "$prefix/share/icons/hicolor/512x512/apps/openmoneybook.png"
mkdir -p "$prefix/share/applications"
cat >"$prefix/share/applications/openmoneybook.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=OpenMoneybook
Comment=Personal finance and budgeting
Exec=openmoneybook
Icon=openmoneybook
Terminal=false
Categories=Office;Finance;
EOF
name=OpenMoneybook-v$v-Linux
tar czf "$out/$name.tar.gz" -C "$prefix" bin share
cat > "$out/$name.run" <<'EOF'
#!/bin/sh
set -eu
home="$HOME/.local"
mkdir -p "$home/bin" "$home/share/applications"
line=$(awk '/^__PAYLOAD__$/{print NR+1;exit}' "$0")
tail -n +"$line" "$0" | tar xzf - -C "$home"
python3 - "$home" <<'PY'
import pathlib,sys
base=pathlib.Path(sys.argv[1])
(base/'share/openmoneybook/package').write_text('RUN\n')
p=base/'share/applications/openmoneybook.desktop'
def quote(s):return '"'+str(s).replace('\\','\\\\').replace('"','\\"').replace('%','%%')+'"'
p.write_text(p.read_text().replace('Exec=openmoneybook','Exec='+quote(base/'bin/openmoneybook')))
PY
echo "Installed. Use the desktop application menu or $home/bin/openmoneybook."
exit 0
__PAYLOAD__
EOF
cat "$out/$name.tar.gz" >>"$out/$name.run"
chmod 755 "$out/$name.run"
echo Arch > "$prefix/share/openmoneybook/package"
cat >"$tmp/pkg/.PKGINFO" <<EOF
pkgname = openmoneybook
pkgver = $v-1
pkgdesc = Personal ledger for a graphical browser
arch = any
size = $(du -sb "$prefix"|cut -f1)
depend = python
depend = xdg-utils
EOF
tar --zstd -cf "$out/$name.pkg.tar.zst" -C "$tmp/pkg" .PKGINFO usr
rm "$tmp/pkg/.PKGINFO"
echo DEB > "$prefix/share/openmoneybook/package"
mkdir "$tmp/pkg/DEBIAN"
cat >"$tmp/pkg/DEBIAN/control" <<EOF
Package: openmoneybook
Version: $v
Section: utils
Priority: optional
Architecture: all
Maintainer: OpenMoneybook project <openmoneybook@users.noreply.github.com>
Depends: python3 (>= 3.8), xdg-utils
Recommends: www-browser
Description: OpenMoneybook personal ledger using the desktop browser
EOF
dpkg-deb -Zxz --build --root-owner-group "$tmp/pkg" "$out/$name.deb"

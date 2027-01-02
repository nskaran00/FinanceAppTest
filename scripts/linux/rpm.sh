#!/bin/bash
# Optional RPM build from the same portable tarball on an RPM build host.
set -euo pipefail
dir=$(realpath "${1:-dist}")
v=$(node -p 'require("./package.json").version')
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp"/{BUILD,BUILDROOT,RPMS,SOURCES,SPECS,SRPMS}
cp "$dir/OpenMoneybook-v$v-Linux.tar.gz" "$tmp/SOURCES/app.tar.gz"
cat >"$tmp/SPECS/openmoneybook.spec" <<EOF
Name: openmoneybook
Version: $v
Release: 1
Summary: OpenMoneybook desktop personal ledger
License: $(head -1 LICENSE |sed 's/ MIT License/MIT/;s/^MIT License$/MIT/')
BuildArch: noarch
Source0: app.tar.gz
Requires: python3 >= 3.8
Requires: xdg-utils
%description
Personal ledger using a local browser window.
%install
mkdir -p %{buildroot}/usr
tar -xzf %{SOURCE0} -C %{buildroot}/usr
echo RPM > %{buildroot}/usr/share/openmoneybook/package
%files
/usr/bin/openmoneybook
/usr/share/openmoneybook
/usr/share/icons/hicolor/512x512/apps/openmoneybook.png
/usr/share/applications/openmoneybook.desktop
EOF
rpmbuild --define "_topdir $tmp" -bb "$tmp/SPECS/openmoneybook.spec"
cp "$tmp"/RPMS/noarch/*.rpm "$dir/OpenMoneybook-v$v-Linux.rpm"

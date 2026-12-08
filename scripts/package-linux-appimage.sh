#!/bin/bash
set -euo pipefail

if [[ $# != 3 ]]; then
  printf 'Usage: %s linux-unpacked runtime-x86_64 output.AppImage\n' "$0" >&2
  exit 2
fi

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)
app=$(realpath -- "$1")
runtime=$(realpath -- "$2")
output=$(realpath -m -- "$3")
cpu=${ALTBASE_BUILD_CPU:-0}
[[ $cpu =~ ^[0-9]+$ ]]
[[ -x $app/altcoinwallet && -f $app/resources/app.asar && $output == *.AppImage ]]
[[ $output != "$app/"* ]]

# AppImage Type 2 runtime release 20251108, Linux x86_64.
expected=2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d
read -r digest _ < <(sha256sum -- "$runtime")
[[ $digest == "$expected" ]]

if [[ -n $(find "$app" -iname '*wallet*secret*' -print -quit) ]]; then
  printf 'Unexpected private source in packaged application\n' >&2
  exit 1
fi

work=$(mktemp -d -- "$(dirname -- "$output")/.altbase-appimage-XXXXXX")
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/app"
cp -a -- "$app/." "$work/app/"
# An unpacked installation may have linked a machine-specific helper at runtime.
if [[ -L $work/app/chrome-sandbox ]]; then
  unlink -- "$work/app/chrome-sandbox"
fi
install -m 0644 -- "$root/logo.png" "$work/app/altbase.png"
cp -- "$work/app/altbase.png" "$work/app/.DirIcon"
ln -s altcoinwallet "$work/app/AppRun"
cat > "$work/app/com.altbase.wallet.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=Altbase Wallet
Exec=altcoinwallet
Icon=altbase
Categories=Office;Finance;
Terminal=false
StartupWMClass=com.altbase.wallet
EOF

taskset -c "$cpu" mksquashfs "$work/app" "$work/app.squashfs" \
  -noappend -processors 1 -mem 512M -all-root -no-xattrs -comp zstd
cat -- "$runtime" "$work/app.squashfs" > "$work/wallet.AppImage"
chmod 0755 "$work/wallet.AppImage"
[[ $("$work/wallet.AppImage" --appimage-offset) == "$(stat -c '%s' -- "$runtime")" ]]
mv -fT -- "$work/wallet.AppImage" "$output"
sha256sum -- "$output"

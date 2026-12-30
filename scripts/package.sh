#!/usr/bin/env bash
# Builds what a release has to download, into build/release:
#
#   Tracklister-<version>.zip             the app for Mac, with the extension for Safari in it
#   Tracklister-for-Chrome-<version>.zip  a folder for Chrome's "Load unpacked"
#
# The Release workflow runs this on a Mac of GitHub's, which has no Apple account in Xcode.
# So Xcode only builds, and the app is signed here, with the "Developer ID Application"
# certificate in the keychain. Then Apple notarises it, for which NOTARY_KEY_PATH,
# NOTARY_KEY_ID and NOTARY_ISSUER_ID name an App Store Connect API key. On your own Mac,
# `npm run package -- --skip-notary` tries everything but that, and calls the files -test.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

version=$(node -p 'JSON.parse(fs.readFileSync("webext/manifest.json")).version')
out=$PWD/build/release
work=$out/work
team=22K4Y64ED2
identity="Developer ID Application: EndCode Ltd ($team)"
rm -rf "$work"
mkdir -p "$work"

if ! security find-identity -v -p codesigning | grep -qF "$identity"; then
  echo "The certificate \"$identity\" is not in the keychain." >&2
  exit 1
fi

# Xcode tells macOS about the app it builds. If that stays, macOS gives Safari the extension
# in there, and not the one of the Tracklister that is installed. So also after a mistake.
built=$work/derived/Build/Intermediates.noindex/ArchiveIntermediates/Tracklister/InstallationBuildProductsLocation/Applications/Tracklister.app
finish() {
  local code=$?
  pluginkit -r "$built/Contents/PlugIns/Tracklister Extension.appex" > /dev/null 2>&1 || true
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u "$built" > /dev/null 2>&1 || true
  # After a mistake its logs stay.
  [ "$code" != 0 ] || rm -rf "$work"
}
trap finish EXIT

echo "Building Tracklister $version"
# Without the project's own entitlements, as Xcode wants an Apple account for those. The
# ones that it makes from the build settings, such as the sandbox, are in what it builds.
if ! xcodebuild -project Tracklister/Tracklister.xcodeproj -scheme Tracklister -configuration Release \
  -destination 'generic/platform=macOS' -derivedDataPath "$work/derived" -archivePath "$work/Tracklister.xcarchive" \
  CODE_SIGN_STYLE=Manual CODE_SIGN_IDENTITY=- CODE_SIGN_ENTITLEMENTS= archive > "$work/xcodebuild.log" 2>&1; then
  grep -E 'error:' "$work/xcodebuild.log" | sort -u >&2 || tail -40 "$work/xcodebuild.log" >&2
  exit 1
fi
app=$work/Tracklister.app
ditto "$work/Tracklister.xcarchive/Products/Applications/Tracklister.app" "$app"

# sign <bundle> <entitlements in the project> <profile>
sign() {
  local id entitlements=$work/entitlements.plist
  id=$(plutil -extract CFBundleIdentifier raw "$1/Contents/Info.plist")
  codesign -d --entitlements - --xml "$1" 2> /dev/null > "$entitlements"
  sed -e "s/\$(TeamIdentifierPrefix)/$team./; s/\$(PRODUCT_BUNDLE_IDENTIFIER)/$id/; s/\$(DEVELOPMENT_TEAM)/$team/" "$2" > "$work/own.plist"
  # It does not take a path with a space in it.
  (cd "$work" && /usr/libexec/PlistBuddy -c 'Merge own.plist' "$entitlements" > /dev/null)
  if grep -qF '$(' "$entitlements" || grep -qF 'get-task-allow' "$entitlements"; then
    echo "The entitlements of $id are not fit for a release:" >&2
    cat "$entitlements" >&2
    exit 1
  fi
  cp "$3" "$1/Contents/embedded.provisionprofile"
  codesign --force --options runtime --timestamp --entitlements "$entitlements" --sign "$identity" "$1"
}
# From the inside out: the app's signature covers the extension and Sparkle, the updater.
sparkle=$app/Contents/Frameworks/Sparkle.framework
for part in "$sparkle"/Versions/B/{XPCServices/Installer.xpc,XPCServices/Downloader.xpc,Autoupdate,Updater.app} "$sparkle"; do
  codesign --force --options runtime --timestamp --preserve-metadata=entitlements --sign "$identity" "$part"
done
sign "$app/Contents/PlugIns/Tracklister Extension.appex" 'Tracklister/Tracklister Extension/Tracklister Extension.entitlements' 'Tracklister/Profiles/Tracklister Extension.provisionprofile'
sign "$app" 'Tracklister/Tracklister/Tracklister Browsers.entitlements' 'Tracklister/Profiles/Tracklister.provisionprofile'
codesign --verify --deep --strict "$app"
echo "Signed by $identity"

label=$version
if [ "${1:-}" = --skip-notary ]; then
  # Not the name of a release: its files may be in the same folder.
  label=$version-test
  echo "Not notarised: macOS will not open this copy on another Mac."
else
  for name in NOTARY_KEY_PATH NOTARY_KEY_ID NOTARY_ISSUER_ID; do
    [ -n "${!name:-}" ] || { echo "$name is not set. To only try the build: npm run package -- --skip-notary" >&2; exit 1; }
  done
  key=(--key "$NOTARY_KEY_PATH" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER_ID")
  echo "Waiting for Apple to notarise it"
  ditto -c -k --keepParent "$app" "$work/notarise.zip"
  xcrun notarytool submit "$work/notarise.zip" "${key[@]}" --wait --timeout 45m --output-format json > "$work/notary.json" || true
  if [ "$(plutil -extract status raw "$work/notary.json" || true)" != Accepted ]; then
    cat "$work/notary.json" >&2
    if id=$(plutil -extract id raw "$work/notary.json"); then xcrun notarytool log "$id" "${key[@]}" >&2 || true; fi
    exit 1
  fi
  xcrun stapler staple -q "$app"
  spctl --assess --type execute --verbose=2 "$app"
fi

rm -f "$out/Tracklister-$label.zip" "$out/Tracklister-for-Chrome-$label.zip"
ditto -c -k --keepParent "$app" "$out/Tracklister-$label.zip"

npm run --silent extensions > /dev/null
cp -R build/extensions/chrome "$work/Tracklister for Chrome"
(cd "$work" && zip -q -X -r "$out/Tracklister-for-Chrome-$label.zip" 'Tracklister for Chrome' -x '*.DS_Store')

ls -l "$out"/Tracklister*-"$label".zip

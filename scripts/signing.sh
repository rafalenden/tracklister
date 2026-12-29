#!/usr/bin/env bash
# For the Release workflow only: puts the Developer ID certificate in a keychain of its own on
# GitHub's Mac, and checks that Apple accepts the key for notarising. Both come from the
# repository's secrets, see RELEASING.md.
set -euo pipefail

if [ "${GITHUB_ACTIONS:-}" != true ]; then
  echo "This changes the keychains that are searched, so it only runs on GitHub." >&2
  exit 1
fi
missing=0
for name in DEVELOPER_ID_CERTIFICATE DEVELOPER_ID_CERTIFICATE_PASSWORD APP_STORE_CONNECT_KEY NOTARY_KEY_ID NOTARY_ISSUER_ID; do
  if [ -z "${!name:-}" ]; then
    echo "::error::The ${name/#NOTARY_/APP_STORE_CONNECT_} secret is not set. See RELEASING.md."
    missing=1
  fi
done
[ "$missing" = 0 ] || exit 1

umask 077
keychain=$RUNNER_TEMP/signing.keychain-db
password=$(uuidgen)
security create-keychain -p "$password" "$keychain"
security set-keychain-settings -lut 21600 "$keychain"
security unlock-keychain -p "$password" "$keychain"

if ! base64 --decode <<< "$DEVELOPER_ID_CERTIFICATE" > "$RUNNER_TEMP/certificate.p12"; then
  echo "::error::DEVELOPER_ID_CERTIFICATE is not the .p12 file in base64."
  exit 1
fi
security import "$RUNNER_TEMP/certificate.p12" -k "$keychain" -P "$DEVELOPER_ID_CERTIFICATE_PASSWORD" -T /usr/bin/codesign
rm "$RUNNER_TEMP/certificate.p12"
# Apple's certificate between ours and its root, in case this Mac does not have it.
curl -fsSL --retry 3 -o "$RUNNER_TEMP/DeveloperIDG2CA.cer" https://www.apple.com/certificateauthority/DeveloperIDG2CA.cer
security import "$RUNNER_TEMP/DeveloperIDG2CA.cer" -k "$keychain" || true
# Lets codesign use the key without a window that asks.
security set-key-partition-list -S apple-tool:,apple: -s -k "$password" "$keychain" > /dev/null
security list-keychains -d user -s "$keychain" login.keychain-db
if ! security find-identity -v -p codesigning "$keychain" | grep -F 'Developer ID Application'; then
  echo "::error::There is no valid Developer ID Application certificate with its key in the .p12 file."
  exit 1
fi

key=$RUNNER_TEMP/notary.p8
# It may have been pasted with literal "\n".
printf '%b\n' "$APP_STORE_CONNECT_KEY" > "$key"
echo "NOTARY_KEY_PATH=$key" >> "$GITHUB_ENV"
if ! xcrun notarytool history --key "$key" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER_ID" > /dev/null; then
  echo "::error::Apple does not accept the App Store Connect key for notarising."
  exit 1
fi
echo "Apple accepts the key for notarising."

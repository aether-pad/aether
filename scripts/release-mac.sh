#!/usr/bin/env bash
# Uploads desktop/release/Aether-mac-{arm64,x64}.zip to a GitHub release on the public repo.
# Make the zips first: npm run app:release. Needs `gh auth login`.
#   scripts/release-mac.sh owner/repo
set -euo pipefail
cd "$(dirname "$0")/.."
REPO="${1:-}"
[ -n "$REPO" ] || { echo "usage: scripts/release-mac.sh owner/repo  (the public GitHub repo for Aether)"; exit 1; }
VERSION="$(node -p 'require("./desktop/package.json").version')"
TAG="v${VERSION}"
ZIPS=(desktop/release/Aether-mac-arm64.zip desktop/release/Aether-mac-x64.zip)
for z in "${ZIPS[@]}"; do [ -f "$z" ] || { echo "missing $z (run: npm run app:release)"; exit 1; }; done
NOTES="Aether ${VERSION} for Mac.

- Apple silicon: Aether-mac-arm64.zip
- Intel: Aether-mac-x64.zip

Unzip, drag Aether.app into Applications, then right-click it and choose Open the first time (it is not notarized by Apple yet), or run:
xattr -dr com.apple.quarantine /Applications/Aether.app"
if gh release view "$TAG" --repo "$REPO" >/dev/null 2>&1; then
  gh release upload "$TAG" "${ZIPS[@]}" --repo "$REPO" --clobber
else
  gh release create "$TAG" "${ZIPS[@]}" --repo "$REPO" --title "Aether ${VERSION}" --notes "$NOTES"
fi
echo "https://github.com/${REPO}/releases/tag/${TAG}"

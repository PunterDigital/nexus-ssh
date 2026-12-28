#!/bin/bash
# The Mac's part of a release: the macOS build (GitHub's macOS runners were never free, Dec 24) and
# the signatures on the Windows installer and the .dmg files (#7473, scripts/sign-update.mjs). release.yml builds Windows
# and leaves a draft release, which nobody sees until `upload` has added them.
#
#   scripts/release-mac.sh build    on the release commit, BEFORE pushing the tag: builds both
#                                   .dmg files and runs the checks CI used to run
#   scripts/release-mac.sh upload   after the Release workflow is done: checks the Windows
#                                   installer, signs it and both .dmg files, attaches everything and
#                                   publishes the release
#
# Build first: a build that fails here then stops the release before anyone sees it.
set -euo pipefail
cd "$(dirname "$0")/.."

[ "$(uname -s)" = Darwin ] || { echo "Run this on a Mac." >&2; exit 1; }

repo=PunterDigital/nexus-ssh
version=$(node -p "require('./package.json').version")
tag="v$version"
commit=$(git rev-parse HEAD)
dmgs=("dist-release/Nexus-$version-arm64.dmg" "dist-release/Nexus-$version-x64.dmg")
# Which commit dist-release was built from, so upload can't attach another build.
stamp=dist-release/.mac-build
files=(
  "dist-release/Nexus-$version-arm64.dmg"
  "dist-release/Nexus-$version-arm64.dmg.blockmap"
  "dist-release/Nexus-$version-x64.dmg"
  "dist-release/Nexus-$version-x64.dmg.blockmap"
  dist-release/latest-mac.yml
)

pnpm() { npx -y "$(node -p "require('./package.json').packageManager.split('+')[0]")" "$@"; }

clean_tree() {
  [ -z "$(git status --porcelain)" ] || { echo "Uncommitted changes: build a release from a clean checkout." >&2; exit 1; }
}

case "${1:-}" in
  build)
    clean_tree
    node scripts/sign-update.mjs check
    rm -f "$stamp"
    pnpm install --frozen-lockfile
    pnpm build
    echo "== Intel (x64) SQLCipher binary next to the arm64 one"
    # Resolved by Node, not through .bin: pnpm leaves an old shim there when a patch moves the package.
    (
      cd -P node_modules/@journeyapps/sqlcipher
      node "$(node -p "require.resolve('@mapbox/node-pre-gyp/bin/node-pre-gyp', { paths: [process.cwd()] })")" install --target_arch=x64 --update-binary
      ls lib/binding
    )
    pnpm exec electron-builder --mac --publish never

    for app in dist-release/mac/Nexus.app dist-release/mac-arm64/Nexus.app; do
      echo "== $app ($(lipo -archs "$app/Contents/MacOS/Nexus"))"
      node scripts/check-asar.mjs "$app/Contents/Resources/app.asar"
      icon=$(/usr/libexec/PlistBuddy -c "Print :CFBundleIconFile" "$app/Contents/Info.plist")
      cmp resources/icon.icns "$app/Contents/Resources/${icon%.icns}.icns"
      codesign --verify --deep --strict "$app"
    done
    for file in "${files[@]}"; do [ -s "$file" ] || { echo "Missing: $file" >&2; exit 1; }; done

    echo "== E2E on the packaged app"
    NEXUS_E2E_EXECUTABLE="$PWD/dist-release/mac-arm64/Nexus.app/Contents/MacOS/Nexus" pnpm exec playwright test

    clean_tree
    echo "$version $commit" > "$stamp"
    echo "Built and checked $tag for macOS from $commit. Next: push the tag, then: scripts/release-mac.sh upload"
    ;;
  upload)
    [ "$(cat "$stamp" 2>/dev/null)" = "$version $commit" ] || { echo "dist-release isn't a checked build of $commit: run 'build' first." >&2; exit 1; }
    tagged=$(gh api "repos/$repo/commits/$tag" --jq .sha)
    [ "$tagged" = "$commit" ] || { echo "$tag is $tagged, this build is $commit." >&2; exit 1; }
    exe="Nexus-Setup-$version.exe"
    win=$(mktemp -d)
    gh release download "$tag" -R "$repo" -D "$win" -p "$exe" -p latest.yml
    echo "== Built by our release workflow, from this commit?"
    # Whoever can change a release's files can't make this proof, so a swapped installer stops here
    # instead of getting our signature.
    for file in "$exe" latest.yml; do
      gh attestation verify "$win/$file" -R "$repo" \
        --signer-workflow "$repo/.github/workflows/release.yml" \
        --source-digest "$commit" --source-ref "refs/tags/$tag" --deny-self-hosted-runners
    done
    node scripts/sign-update.mjs sign "$version" "$win/$exe" "${dmgs[@]}"
    # Fails when a file is already there: a published asset is never replaced silently.
    gh release upload "$tag" "${files[@]}" "$win/$exe.sig" "${dmgs[@]/%/.sig}" -R "$repo"
    gh release edit "$tag" -R "$repo" --draft=false --latest
    gh release view "$tag" -R "$repo" --json assets --jq '.assets[].name'
    ;;
  *)
    echo "Usage: scripts/release-mac.sh build|upload" >&2
    exit 2
    ;;
esac

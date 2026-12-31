#!/usr/bin/env bash
set -euo pipefail

sandbox=$(mktemp -d)
trap 'rm -rf "$sandbox"' EXIT
export sandbox PATH="$sandbox:$PATH"
cp scripts/publish-sdk.sh "$sandbox/"
cd "$sandbox"
mkdir -p packages/{sdk,shared}
for package in sdk shared; do
  echo "{\"name\":\"$package\",\"version\":\"1.0.0\"}" >"packages/$package/package.json"
done

cat >npm <<'MOCK'
#!/usr/bin/env bash
if [[ -f "$sandbox/$2" ]]; then
  echo '"1.0.0"'
else
  echo "{\"error\":{\"code\":\"${ERROR:-E404}\"}}"
  exit 1
fi
MOCK
cat >pnpm <<'MOCK'
#!/usr/bin/env bash
set -eu
name=$(basename "$PWD")
if [[ "$name" == "${FAIL:-}" ]]; then exit 1; fi
echo "$name $*" >>"$sandbox/calls"
touch "$sandbox/$name@1.0.0"
MOCK
chmod +x npm pnpm
export GITHUB_REF=refs/heads/ci/npm
if ERROR=E401 bash publish-sdk.sh https://example.invalid; then exit 1; fi
[[ ! -f calls ]]
if FAIL=sdk bash publish-sdk.sh https://example.invalid; then exit 1; fi
bash publish-sdk.sh https://example.invalid
bash publish-sdk.sh https://example.invalid
[[ $(wc -l <calls) == 2 && $(grep -c -- '--tag alpha' calls) == 2 ]]
rm shared@1.0.0 sdk@1.0.0
GITHUB_REF=refs/heads/main bash publish-sdk.sh https://example.invalid
[[ $(grep -c -- '--tag latest' calls) == 2 ]]

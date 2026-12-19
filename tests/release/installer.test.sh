#!/usr/bin/env bash
# tests/release/installer.test.sh — offline regression tests for the release installer bundle.
set -euo pipefail
cd "$(dirname "$0")/../.."

test_count=0
pass_count=0
pass() { echo "PASS: $1"; pass_count=$((pass_count + 1)); test_count=$((test_count + 1)); }
fail() { echo "FAIL: $1"; test_count=$((test_count + 1)); }

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

release_dir="$tmp/releases"
out_dir="$tmp/out"
config="$tmp/config.json"
mkdir -p "$release_dir/bundle-demo" "$release_dir/ref-demo" "$release_dir/empty-demo"

# Fixture 1: an archive bundle with a checksum file.
mkdir -p "$tmp/demo-src/demo"
printf 'hello from demo\n' > "$tmp/demo-src/demo/hello.txt"
tar -C "$tmp/demo-src" -czf "$release_dir/bundle-demo/demo-0.1.0.tar.gz" demo
(cd "$release_dir/bundle-demo" && sha256sum demo-0.1.0.tar.gz > SHA256SUMS)
printf 'v0.1.0\n' > "$release_dir/bundle-demo/tag.txt"

# Fixture 2: a container-only reference component.
printf 'v0.2.0\n' > "$release_dir/ref-demo/tag.txt"

# Fixture 3: a bundle component whose release has no assets yet.
printf 'v0.3.0\n' > "$release_dir/empty-demo/tag.txt"

cat > "$config" <<'EOF'
{
  "schema_version": 1,
  "components": [
    {
      "name": "bundle-demo",
      "display_name": "Demo Bundle",
      "repo": "HomericIntelligence/DemoBundle",
      "kind": "bundle",
      "assets": ["*.tar.gz"]
    },
    {
      "name": "ref-demo",
      "display_name": "Demo Reference",
      "repo": "HomericIntelligence/DemoRef",
      "kind": "references",
      "assets": [],
      "containers": [{"repository": "ghcr.io/homericintelligence/demo", "tag": "{tag}"}],
      "pypi_packages": ["demo-pkg"]
    },
    {
      "name": "empty-demo",
      "display_name": "Empty Demo",
      "repo": "HomericIntelligence/DemoEmpty",
      "kind": "bundle",
      "assets": ["*.tar.gz"],
      "allow_empty": true
    }
  ]
}
EOF

if python3 scripts/release/build_installer.py \
  --config "$config" --version 0.9.0 --release-dir "$release_dir" --output-dir "$out_dir" \
  >/tmp/odysseus-installer-build.log 2>&1; then
  pass "installer archive built from fixture releases"
else
  fail "installer archive build failed: $(cat /tmp/odysseus-installer-build.log)"
fi

archive="$out_dir/odysseus-installer-0.9.0.tar.gz"
checksum="$archive.sha256"
if [[ -f "$archive" ]]; then
  pass "installer archive exists"
else
  fail "installer archive missing"
fi
if [[ -f "$checksum" ]] && (cd "$out_dir" && sha256sum -c "$(basename "$checksum")" >/dev/null); then
  pass "installer archive checksum verifies"
else
  fail "installer archive checksum verification failed"
fi

extract_dir="$tmp/extract"
mkdir -p "$extract_dir"
tar -xzf "$archive" -C "$extract_dir"
bundle="$extract_dir/odysseus-installer-0.9.0"
if [[ -x "$bundle/install.sh" ]]; then
  pass "bundle install.sh is executable"
else
  fail "bundle install.sh missing or not executable"
fi

if bash "$bundle/install.sh" --check > "$tmp/check.log" 2>&1; then
  pass "bundle --check verifies checksums"
else
  fail "bundle --check failed: $(cat "$tmp/check.log")"
fi
if grep -q "bundle-demo" "$tmp/check.log" && grep -q "ref-demo" "$tmp/check.log" && grep -q "empty-demo" "$tmp/check.log"; then
  pass "bundle --check lists all components"
else
  fail "bundle --check omitted components"
fi

prefix="$tmp/prefix"
if bash "$bundle/install.sh" --install --prefix "$prefix" --offline > "$tmp/install.log" 2>&1; then
  pass "bundle --install succeeds"
else
  fail "bundle --install failed: $(cat "$tmp/install.log")"
fi
if [[ -f "$prefix/share/odysseus/bundle-demo/demo/hello.txt" ]]; then
  pass "bundle archive extracted into prefix"
else
  fail "bundle archive not extracted"
fi
if grep -qx "ghcr.io/homericintelligence/demo:v0.2.0" "$prefix/share/odysseus/container-images.txt" 2>/dev/null; then
  pass "container reference recorded"
else
  fail "container reference missing"
fi
if grep -qx "pypi:demo-pkg" "$prefix/share/odysseus/package-references.txt" 2>/dev/null; then
  pass "package reference recorded"
else
  fail "package reference missing"
fi

# Tamper detection: modify a bundled asset and expect --check to fail.
tampered="$tmp/tampered"
cp -R "$bundle" "$tampered"
printf 'tampered\n' >> "$tampered/components/bundle-demo/demo-0.1.0.tar.gz"
if bash "$tampered/install.sh" --check >/dev/null 2>&1; then
  fail "tampered bundle passed checksum verification"
else
  pass "tampered bundle rejected"
fi

echo ""
echo "Results: ${pass_count}/${test_count} tests passed"
[ "$pass_count" -eq "$test_count" ]

#!/usr/bin/env python3
"""Build the top-level Odysseus release installer archive.

The installer bundles the latest published release artifacts of every
HomericIntelligence component into one offline-verifiable tarball.  The
archive contains a manifest, per-component release metadata, a global
SHA256SUMS file, and the install.sh/installer.py entry points.

Examples:
    python3 scripts/release/build_installer.py --version 0.5.0 --output-dir dist
    python3 scripts/release/build_installer.py --version 0.1.0 \
        --release-dir /path/to/local-releases --config /path/to/config.json \
        --output-dir /tmp/installer
"""

from __future__ import annotations

import argparse
import datetime as dt
import fnmatch
import hashlib
import json
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_CONFIG = ROOT / "configs" / "release-installer.json"
INSTALLER_PY = ROOT / "scripts" / "release" / "installer.py"
INSTALLER_SH = ROOT / "scripts" / "release" / "installer.sh"


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def run_checked(cmd: list[str], cwd: Path | None = None) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, cwd=cwd, check=True, text=True, capture_output=True)


def gh_release_metadata(repo: str, allow_tag_fallback: bool) -> dict[str, Any]:
    proc = subprocess.run(
        ["gh", "release", "view", "-R", repo, "--json", "tagName,url,assets"],
        text=True,
        capture_output=True,
    )
    if proc.returncode == 0:
        data = json.loads(proc.stdout)
        data["url"] = data.get("url") or f"https://github.com/{repo}/releases/tag/{data['tagName']}"
        return data
    if not allow_tag_fallback:
        raise RuntimeError(f"gh release view failed for {repo}: {proc.stderr.strip()}")

    tags = subprocess.run(
        ["gh", "api", f"repos/{repo}/tags?per_page=1", "--jq", ".[0].name"],
        text=True,
        capture_output=True,
    )
    if tags.returncode != 0 or not tags.stdout.strip():
        raise RuntimeError(
            f"could not resolve a release or tag for {repo}: {proc.stderr.strip()}"
        )
    tag = tags.stdout.strip().splitlines()[0]
    return {
        "tagName": tag,
        "url": f"https://github.com/{repo}/releases/tag/{tag}",
        "assets": [],
    }


def matches_pattern(name: str, patterns: list[str]) -> bool:
    return any(fnmatch.fnmatchcase(name, pattern) for pattern in patterns)


def verify_checksum_file(path: Path, base: Path) -> None:
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split(None, 1)
        if len(parts) != 2 or len(parts[0]) != 64:
            continue
        expected, name = parts[0].lower(), parts[1].lstrip("*").strip()
        target = base / name
        if not target.is_file():
            continue
        actual = sha256_file(target)
        if actual != expected:
            raise RuntimeError(
                f"upstream checksum mismatch for {target}: expected {expected}, got {actual}"
            )


def verify_sidecar_checksums(dest: Path) -> None:
    for sidecar in sorted(dest.glob("*.sha256")):
        text = sidecar.read_text(encoding="utf-8").strip()
        if not text:
            continue
        digest = text.split()[0].lower()
        if len(digest) != 64:
            continue
        target = sidecar.with_name(sidecar.name[: -len(".sha256")])
        if not target.is_file() and len(text.split()) > 1:
            candidate = sidecar.parent / text.split(None, 1)[1].lstrip("*").strip()
            if candidate.is_file():
                target = candidate
        if target.is_file() and sha256_file(target) != digest:
            raise RuntimeError(
                f"upstream checksum mismatch for {target}: expected {digest}, got {sha256_file(target)}"
            )


def download_component_assets(
    component: dict[str, Any], tag: str, assets: list[dict[str, Any]], dest: Path
) -> None:
    patterns = component.get("assets") or []
    names = [asset["name"] for asset in assets if matches_pattern(asset["name"], patterns)]
    if not names and patterns and not component.get("allow_empty", False):
        raise RuntimeError(
            f"{component['name']}: release {tag} has no assets matching {patterns}"
        )
    for name in sorted(set(names)):
        run_checked(
            [
                "gh",
                "release",
                "download",
                tag,
                "-R",
                component["repo"],
                "--pattern",
                name,
                "--dir",
                str(dest),
                "--clobber",
            ]
        )


def download_pypi_packages(component: dict[str, Any], version: str, dest: Path) -> None:
    for package in component.get("pypi_packages", []):
        spec = f"{package}=={version}"
        run_checked(
            [
                sys.executable,
                "-m",
                "pip",
                "download",
                "--no-deps",
                "--dest",
                str(dest),
                spec,
            ]
        )


def resolve_container_refs(component: dict[str, Any], tag: str, version: str) -> list[str]:
    refs: list[str] = []
    for entry in component.get("containers", []) or []:
        if isinstance(entry, str):
            refs.append(entry.format(tag=tag, version=version))
        else:
            repository = entry["repository"]
            image_tag = entry.get("tag", "{tag}").format(tag=tag, version=version)
            refs.append(f"{repository}:{image_tag}")
    return refs


def collect_component(
    component: dict[str, Any],
    *,
    release_dir: Path | None,
    output_components: Path,
    dry_run: bool,
) -> dict[str, Any]:
    name = component["name"]
    repo = component["repo"]
    dest = output_components / name
    dest.mkdir(parents=True, exist_ok=True)
    allow_tag_fallback = component.get("kind") in {"references", "container"} or not component.get("assets")

    if release_dir is not None:
        fixture = release_dir / name
        if not fixture.is_dir():
            raise RuntimeError(f"fixture release directory not found: {fixture}")
        tag = (fixture / "tag.txt").read_text(encoding="utf-8").strip() if (fixture / "tag.txt").is_file() else "v0.0.0"
        url = f"https://github.com/{repo}/releases/tag/{tag}"
        for path in sorted(fixture.iterdir()):
            if path.name == "tag.txt" or not path.is_file():
                continue
            shutil.copy2(path, dest / path.name)
    else:
        metadata = gh_release_metadata(repo, allow_tag_fallback)
        tag = metadata["tagName"]
        url = metadata.get("url", f"https://github.com/{repo}/releases/tag/{tag}")
        assets = metadata.get("assets", []) or []
        download_component_assets(component, tag, assets, dest)
        if component.get("download_pypi"):
            download_pypi_packages(component, tag.lstrip("v"), dest)

    verify_checksum_file(dest / "SHA256SUMS", dest) if (dest / "SHA256SUMS").is_file() else None
    if (dest / "checksums.txt").is_file():
        verify_checksum_file(dest / "checksums.txt", dest)
    verify_sidecar_checksums(dest)

    asset_records = []
    for path in sorted(dest.iterdir()):
        if path.is_file():
            asset_records.append(
                {
                    "name": path.name,
                    "sha256": sha256_file(path),
                    "size": path.stat().st_size,
                }
            )

    if (
        component.get("kind") not in {"references", "container", "pypi"}
        and not asset_records
        and not component.get("allow_empty", False)
    ):
        raise RuntimeError(f"{name}: no release assets were collected")

    record: dict[str, Any] = {
        "name": name,
        "display_name": component.get("display_name", name),
        "repo": repo,
        "tag": tag,
        "version": tag.lstrip("v"),
        "url": url,
        "kind": component.get("kind", "bundle"),
        "path": f"components/{name}",
        "assets": asset_records,
        "containers": resolve_container_refs(component, tag, tag.lstrip("v")),
        "pypi_packages": list(component.get("pypi_packages", []) or []),
        "npm_packages": list(component.get("npm_packages", []) or []),
    }
    (dest / "release.json").write_text(
        json.dumps(record, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    return record


def write_bundle_files(bundle: Path, manifest: dict[str, Any]) -> None:
    shutil.copy2(INSTALLER_PY, bundle / "installer.py")
    shutil.copy2(INSTALLER_SH, bundle / "install.sh")
    (bundle / "install.sh").chmod(0o755)
    (bundle / "installer.py").chmod(0o755)
    (bundle / "manifest.json").write_text(
        json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )

    rows = [
        f"| {component['display_name']} | `{component['tag']}` | `{component['kind']}` | {len(component['assets'])} |"
        for component in manifest["components"]
    ]
    readme = "\n".join(
        [
            f"# Odysseus {manifest['version']} Release Installer",
            "",
            "This archive bundles the published release artifacts of the",
            "HomericIntelligence component repositories.",
            "",
            "## Verify and inspect",
            "",
            "```bash",
            "./install.sh --check",
            "```",
            "",
            "## Install",
            "",
            "```bash",
            "./install.sh --install --prefix \"$HOME/.local/odysseus\"",
            "```",
            "",
            "Python packages are installed into `<prefix>/venv` using the bundled wheels.",
            "Bundles, archives, and native packages are extracted into",
            "`<prefix>/share/odysseus/<component>`. Container-only components are",
            "recorded in `<prefix>/share/odysseus/container-images.txt` for pull or",
            "deployment by the operator.",
            "",
            "## Components",
            "",
            "| Component | Release | Kind | Assets |",
            "| --- | --- | --- | --- |",
            *rows,
            "",
        ]
    )
    (bundle / "README.md").write_text(readme, encoding="utf-8")


def write_global_checksums(bundle: Path) -> None:
    lines = []
    for path in sorted(p for p in bundle.rglob("*") if p.is_file()):
        rel = path.relative_to(bundle)
        if rel.name == "SHA256SUMS":
            continue
        lines.append(f"{sha256_file(path)}  {rel.as_posix()}")
    (bundle / "SHA256SUMS").write_text("\n".join(lines) + "\n", encoding="utf-8")


def build_archive(bundle: Path, archive_path: Path) -> None:
    archive_path.parent.mkdir(parents=True, exist_ok=True)
    root_name = bundle.name
    with tempfile.TemporaryDirectory() as tmp:
        stage = Path(tmp) / root_name
        shutil.copytree(bundle, stage)
        with tarfile.open(archive_path, "w:gz") as tar:
            for path in sorted(stage.rglob("*")):
                arcname = Path(root_name) / path.relative_to(stage)
                tar.add(path, arcname=arcname.as_posix(), recursive=False)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG)
    parser.add_argument("--version", required=True, help="Odysseus release version (without v)")
    parser.add_argument("--output-dir", type=Path, default=ROOT / "dist")
    parser.add_argument(
        "--release-dir",
        type=Path,
        help="Use local fixture releases instead of querying GitHub via gh",
    )
    parser.add_argument("--dry-run", action="store_true", help="Collect and validate only")
    args = parser.parse_args(argv)

    config = json.loads(args.config.read_text(encoding="utf-8"))
    if config.get("schema_version") != 1:
        raise SystemExit(f"unsupported config schema_version: {config.get('schema_version')!r}")

    version = args.version.lstrip("v")
    if not version:
        raise SystemExit("--version must not be empty")

    args.output_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="odysseus-installer-") as tmp:
        bundle = Path(tmp) / f"odysseus-installer-{version}"
        components_dir = bundle / "components"
        components_dir.mkdir(parents=True)
        components = [
            collect_component(
                component,
                release_dir=args.release_dir,
                output_components=components_dir,
                dry_run=args.dry_run,
            )
            for component in config["components"]
        ]
        manifest = {
            "schema_version": 1,
            "name": "odysseus-installer",
            "version": version,
            "generated_at": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "components": components,
        }
        write_bundle_files(bundle, manifest)
        write_global_checksums(bundle)
        archive_path = args.output_dir / f"odysseus-installer-{version}.tar.gz"
        if args.dry_run:
            print(f"DRY-RUN OK: {len(components)} components for Odysseus {version}")
            return 0
        build_archive(bundle, archive_path)
        checksum_path = archive_path.with_name(archive_path.name + ".sha256")
        checksum_path.write_text(f"{sha256_file(archive_path)}  {archive_path.name}\n", encoding="utf-8")
        print(f"Built {archive_path} ({archive_path.stat().st_size} bytes)")
        print(f"Checksum {checksum_path}")
        for component in components:
            print(
                f"  {component['name']:<14} {component['tag']:<10} "
                f"kind={component['kind']:<10} assets={len(component['assets'])}"
            )
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (RuntimeError, subprocess.CalledProcessError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        sys.exit(1)

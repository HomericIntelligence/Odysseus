#!/usr/bin/env python3
"""Install a bundled Odysseus release installer archive."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tarfile
import zipfile
from pathlib import Path

BUNDLE_ROOT = Path(__file__).resolve().parent


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def verify_checksums() -> None:
    checksums = BUNDLE_ROOT / "SHA256SUMS"
    if not checksums.is_file():
        raise SystemExit("ERROR: bundle SHA256SUMS is missing")
    verified = 0
    for line in checksums.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split(None, 1)
        if len(parts) != 2 or len(parts[0]) != 64:
            raise SystemExit(f"ERROR: malformed SHA256SUMS line: {line!r}")
        expected, rel = parts[0].lower(), parts[1].lstrip("*").strip()
        target = (BUNDLE_ROOT / rel).resolve()
        try:
            target.relative_to(BUNDLE_ROOT.resolve())
        except ValueError as exc:
            raise SystemExit(f"ERROR: unsafe path in SHA256SUMS: {rel!r}") from exc
        if not target.is_file():
            raise SystemExit(f"ERROR: checksum target missing: {rel}")
        actual = sha256_file(target)
        if actual != expected:
            raise SystemExit(f"ERROR: checksum mismatch for {rel}: expected {expected}, got {actual}")
        verified += 1
    if verified == 0:
        raise SystemExit("ERROR: SHA256SUMS contains no entries")
    print(f"OK: verified {verified} bundle file checksums")


def load_manifest() -> dict:
    manifest_path = BUNDLE_ROOT / "manifest.json"
    if not manifest_path.is_file():
        raise SystemExit("ERROR: manifest.json is missing")
    return json.loads(manifest_path.read_text(encoding="utf-8"))


def safe_archive_target(dest: Path, name: str) -> Path:
    target = (dest / name).resolve()
    base = dest.resolve()
    try:
        target.relative_to(base)
    except ValueError as exc:
        raise SystemExit(f"ERROR: archive member escapes destination: {name!r}") from exc
    return target


def extract_tar(path: Path, dest: Path) -> None:
    dest.mkdir(parents=True, exist_ok=True)
    with tarfile.open(path, "r:*") as tar:
        for member in tar.getmembers():
            target = safe_archive_target(dest, member.name)
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            if member.issym():
                if os.path.isabs(member.linkname):
                    raise SystemExit(f"ERROR: absolute symlink in archive: {member.linkname!r}")
                link_path = Path(member.name).parent / member.linkname
                safe_archive_target(dest, str(link_path))
                target.parent.mkdir(parents=True, exist_ok=True)
                if target.exists() or target.is_symlink():
                    target.unlink()
                os.symlink(member.linkname, target)
                continue
            if not member.isfile():
                continue
            source = tar.extractfile(member)
            if source is None:
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with source, target.open("wb") as handle:
                shutil.copyfileobj(source, handle)
            mode = member.mode & 0o777
            if mode:
                os.chmod(target, mode)


def extract_zip(path: Path, dest: Path) -> None:
    dest.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(path) as zf:
        for info in zf.infolist():
            target = safe_archive_target(dest, info.filename)
            if info.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(info) as source, target.open("wb") as handle:
                shutil.copyfileobj(source, handle)


def stage_component(component: dict, prefix: Path) -> Path:
    source = BUNDLE_ROOT / component["path"]
    target = prefix / "share" / "odysseus" / "releases" / component["name"]
    if target.exists():
        shutil.rmtree(target)
    shutil.copytree(source, target)
    return target


def extract_bundle(staged: Path, target: Path) -> None:
    target.mkdir(parents=True, exist_ok=True)
    for path in sorted(staged.iterdir()):
        if not path.is_file() or path.name == "release.json":
            continue
        if path.name.lower().endswith((".tar.gz", ".tgz")):
            extract_tar(path, target)
        elif path.name.endswith(".zip"):
            extract_zip(path, target)
        else:
            shutil.copy2(path, target / path.name)


def venv_python(prefix: Path) -> Path:
    venv = prefix / "venv"
    python = venv / "bin" / "python"
    if not python.is_file():
        subprocess.run([sys.executable, "-m", "venv", str(venv)], check=True)
    return python


def install_python_wheels(staged: Path, prefix: Path, offline: bool) -> None:
    wheels = sorted(staged.glob("*.whl"))
    if not wheels:
        print(f"  note: {staged.parent.name} has no wheel; staged only")
        return
    python = venv_python(prefix)
    cmd = [str(python), "-m", "pip", "install", "--find-links", str(staged)]
    if offline:
        cmd.extend(["--no-index", "--no-deps"])
    cmd.extend(str(wheel) for wheel in wheels)
    subprocess.run(cmd, check=True)


def install_native(staged: Path, target: Path) -> None:
    target.mkdir(parents=True, exist_ok=True)
    for path in sorted(staged.iterdir()):
        if not path.is_file() or path.name == "release.json":
            continue
        if path.suffix == ".deb" and os.geteuid() == 0 and shutil.which("apt-get"):
            subprocess.run(
                ["apt-get", "install", "-y", "--no-install-recommends", str(path)],
                check=True,
            )
        elif path.suffix == ".rpm" and os.geteuid() == 0 and shutil.which("dnf"):
            subprocess.run(["dnf", "install", "-y", str(path)], check=True)
        elif path.suffix == ".rpm" and os.geteuid() == 0 and shutil.which("rpm"):
            subprocess.run(["rpm", "-Uvh", str(path)], check=True)
        elif path.name.lower().endswith((".tar.gz", ".tgz")):
            extract_tar(path, target)
        elif path.suffix == ".zip":
            extract_zip(path, target)
        elif path.name not in {"SHA256SUMS", "release-manifest.json", "checksums.txt"}:
            shutil.copy2(path, target / path.name)


def write_references(manifest: dict, prefix: Path) -> None:
    share = prefix / "share" / "odysseus"
    share.mkdir(parents=True, exist_ok=True)
    containers = [ref for component in manifest["components"] for ref in component.get("containers", [])]
    pypi = [pkg for component in manifest["components"] for pkg in component.get("pypi_packages", [])]
    npm = [pkg for component in manifest["components"] for pkg in component.get("npm_packages", [])]
    if containers:
        (share / "container-images.txt").write_text("\n".join(containers) + "\n", encoding="utf-8")
    if pypi or npm:
        lines = [f"pypi:{pkg}" for pkg in pypi] + [f"npm:{pkg}" for pkg in npm]
        (share / "package-references.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")


def install(manifest: dict, prefix: Path, offline: bool) -> None:
    prefix.mkdir(parents=True, exist_ok=True)
    for component in manifest["components"]:
        staged = stage_component(component, prefix)
        target = prefix / "share" / "odysseus" / component["name"]
        kind = component.get("kind", "bundle")
        print(f"Installing {component['name']} {component['tag']} ({kind})")
        if kind == "python":
            install_python_wheels(staged, prefix, offline)
        elif kind == "native":
            install_native(staged, target)
        elif kind == "references":
            pass
        elif kind == "pypi":
            install_python_wheels(staged, prefix, offline)
        else:
            extract_bundle(staged, target)
    write_references(manifest, prefix)
    print(f"Install complete: {prefix}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Verify checksums and print contents")
    parser.add_argument("--install", action="store_true", help="Install bundled components")
    parser.add_argument(
        "--prefix",
        type=Path,
        default=Path.home() / ".local" / "odysseus",
        help="Install prefix (default: ~/.local/odysseus)",
    )
    parser.add_argument("--offline", action="store_true", help="Do not fetch Python dependencies")
    args = parser.parse_args(argv)
    if not args.check and not args.install:
        args.check = True

    manifest = load_manifest()
    verify_checksums()
    print(f"Odysseus {manifest['version']} installer — {len(manifest['components'])} components")
    for component in manifest["components"]:
        print(
            f"  {component['name']:<14} {component['tag']:<10} "
            f"kind={component['kind']:<10} assets={len(component['assets'])}"
        )
    if args.install:
        install(manifest, args.prefix, args.offline)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except subprocess.CalledProcessError as exc:
        print(f"ERROR: command failed with exit code {exc.returncode}", file=sys.stderr)
        sys.exit(exc.returncode or 1)

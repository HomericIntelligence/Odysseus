# Linux x86-64 packaging and tag-triggered releases

This document defines the release contract for Odysseus and every ecosystem
repository. Proteus owns the shared implementation in
`.github/workflows/linux-x86-release.yml`; each repository owns its build
commands and `.release/linux-x86.json` configuration.

## Contract

1. **Tag is the release identity.** A tag matching the repository's declared
   pattern (normally `vMAJOR.MINOR.PATCH`) triggers the release path. Builds
   run from the tagged commit. Publishing from a branch or a manual
   `workflow_dispatch` is not allowed.
2. **Tag commit must be on `main`.** The release preflight checks that the tag
   commit is an ancestor of `origin/main`. Protected tag rules belong to each
   repository.
3. **One entry point per repository.** A repository has a thin release caller
   workflow pinned to a full Proteus commit SHA. The same SHA is passed as
   `tooling_ref`. Pull requests and pushes to `main` call the same workflow with
   `publish: false`; tag pushes call it with `publish: true`.
4. **Read-only build, restricted publish.** Build and smoke jobs have
   `contents: read` and no registry credentials. The publishing job runs in the
   `release` environment and is the only job with release/registry write
   permissions. GitHub requires a reusable-workflow caller to allow every
   permission a possible called job declares; the called preflight/build jobs
   downgrade themselves to `contents: read`, and publishing jobs are skipped on
   dry-runs (`publish: false`). PyPI publication uses the `pypi` environment and
   OIDC trusted publishing from a same-repository caller job, because PyPI does
   not accept a reusable workflow as a Trusted Publisher.
5. **Every artifact is verified before publication.** Non-OCI artifacts are
   staged, smoke-tested on an Ubuntu x86-64 runner, checksummed, uploaded to a
   draft release, and checked against the draft asset list. OCI images are
   built and smoke-tested for `linux/amd64`, pushed by digest, and recorded in
   `release-manifest.json`. The release is finalized only after every required
   job succeeds, then downloaded back from GitHub and verified against
   `SHA256SUMS`.
6. **No published release is overwritten.** A rerun replaces an unfinished
   draft only. An already published tag fails the publish job instead of
   silently replacing assets or moving a tag.
7. **Accurate architecture labels.**
   - OCI images are built for `linux/amd64`.
   - Native ELF packages target x86-64 and are built on Ubuntu x86-64 runners.
   - Pure-Python wheels and portable plugin/dataset/skill archives are
     architecture-independent, but their smoke tests run on x86-64 Linux.
   - A wheel that bundles native code must carry a platform tag that matches
     its payload.

## Shared workflow

Proteus provides:

- `.github/workflows/linux-x86-release.yml` — reusable workflow with
  `workflow_call` inputs `tooling_ref`, `config_path`, `publish`, and `tag`.
- `scripts/release/release_config.py` — config validation, version/tag
  preflight, and release-note extraction.
- `scripts/release/release_assets.py` — artifact staging, collection, manifest
  and checksum generation, image digest recording, and readback verification.
- `tests/unit/test_release_tooling.py` — unit tests for the tooling.

Callers must pin `uses:` and `tooling_ref:` to the same full commit SHA in
Proteus. Branch or moving-tag references are not accepted.

### Tag creation and `GITHUB_TOKEN`

A tag created with the repository `GITHUB_TOKEN` does not trigger another
workflow run. Release automation that creates tags (for example release-please
or a version-bump workflow) must call the shared workflow directly with
`workflow_call` in the same workflow. Human-created or GitHub-App-created tags
use the normal `push.tags` caller.

### Existing publishers

A repository must have one publisher for a given version tag and image name:

- Versioned image tags (including `latest`) come only from the tag release
  path.
- Continuous builds from `main` may publish development tags such as `main` or
  a commit SHA, but must never publish semver or `latest` tags.
- Existing PyPI/npm publication remains supported; duplicate publication of
  the same tag from two workflows must be removed.

## Repository artifact matrix

| Repository | Linux x86-64 release artifacts | Authoritative version source(s) | Notes |
|---|---|---|---|
| Odysseus | Fleet web `linux/amd64` OCI image; checksum/digest manifest | `pixi.toml` release version | Meta-repo and Fleet web server. |
| AchaeanFleet | Base and vessel `linux/amd64` OCI images; digest manifest and SBOMs | `pixi.toml` | Preserve any existing extra architectures where already built. |
| Agamemnon | C++ server/healthcheck archive and DEB; Python client wheel/sdist; `linux/amd64` OCI image | `CMakeLists.txt`; Python client `agamemnon/pyproject.toml` | Existing client and image publishers must not race the tag release. |
| Argus | Atlas, exporter, and jetstream-consumer `linux/amd64` OCI images; digest manifest and SBOMs | `pixi.toml` | Exporter/consumer images currently publish from `main`; split development tags from release tags. |
| Athena | Portable plugin archive and npm packages | `package.json`; plugin manifest | `agent-contract-v*` tags are governance tags, not package releases. |
| Charybdis | Native CLI/library archive and DEB; `linux/amd64` OCI image | `CMakeLists.txt` | C++ project; root `pyproject.toml` is build tooling only. |
| Hephaestus | Python wheels and sdists for published packages; checksums | Package manifests and release tag | Keep existing protected `pypi` publication path. |
| Hermes | Python wheel/sdist; `linux/amd64` OCI image; digest manifest | `pyproject.toml`, `pixi.toml` | Add native tag release alongside current GHCR publishing. |
| Keystone | DEB, RPM, TGZ, ZIP CPack packages; checksums and SBOM | `CMakeLists.txt` | release-please creates the tag; call the shared workflow directly. |
| Mnemosyne | Portable skills archive; wheel/sdist; checksums | `pyproject.toml` | Skills/data artifacts are not architecture-specific. |
| Myrmidons | Portable dataset archive; checksum; validator smoke test | `pyproject.toml` | Dataset snapshot is architecture-independent. |
| Nestor | C++ server archive and DEB; `linux/amd64` OCI image; digest manifest | `CMakeLists.txt` | Add tag release and native packaging. |
| Odyssey | `.mojopkg`, `linux-64` conda package, platform-correct wheel, source archive, `linux/amd64` OCI image | `pyproject.toml` and Mojo metadata | Wheel must not be `py3-none-any` if it contains native Mojo payloads. |
| Proteus | Python wheel/sdist; checksums | `pixi.toml`, `dagger/package.json`, `pyproject.toml` | Owns the shared release workflow. |
| Scylla | Python wheel/sdist; PyPI publication; checksums | `pyproject.toml` | Make the tag path self-contained. |
| Telemachy | Python wheel/sdist; PyPI publication; checksums | `pyproject.toml`, `src/telemachy/__init__.py` | `pixi.toml` version is build tooling unless explicitly published. |

## Adoption checklist

For each repository:

1. Add `.release/linux-x86.json` with valid version sources, build/smoke
   commands, artifact globs or OCI metadata, and publication targets.
2. Add the thin release caller workflow for pull request/main dry-runs and tag
   publication, pinned to a released Proteus commit.
3. Remove or constrain duplicate publishers so only the tag path publishes
   release tags, images, or registries.
4. Run the config validator and the dry-run packaging job. A real release
   requires an operator to bump versions, merge, create the protected tag, and
   verify the resulting GitHub Release.
5. Enable `release` and `pypi` environment protections and a protected tag
   ruleset where the repository owner requires them.

## Documented equivalents and blockers

Some repositories keep a tag publisher with repository-specific policy gates
and use the shared workflow for PR/main packaging validation. Their tag path is
still tag-only and produces Linux x86-64 artifacts:

- **Scylla** keeps the OIDC/PyPI publisher enforced by
  `scripts/check_release_pipeline.py`, and now attaches smoke-installed
  distributions and `SHA256SUMS` to the tag GitHub Release.
- **Argus** keeps its exporter bundle and Atlas image tag release, plus main
  development image builds.
- **Charybdis** keeps its amd64/arm64 binary and multi-arch container release
  with Trivy scanning, provenance, and SBOM attestation.
- **AchaeanFleet** keeps its vessel image matrix, which builds local base images
  in the same job before building the vessel.
- **Odyssey** keeps its Mojo package, conda, platform-tagged wheel, source
  archive, and container release pipeline in `release.yml`.
- **Hephaestus** keeps its protected PyPI trusted-publishing and docs recovery
  flow in `release.yml`.
- **Athena** keeps its signed-tag, plugin-archive, and npm provenance release.
  Athena's repository Actions allowlist blocks external reusable workflows
  (including Proteus), so no shared-workflow caller is added without an
  explicit policy change.

## Rollout status and evidence

See [rollout-status.md](rollout-status.md) for per-repository implementation
status, verification evidence, and remaining operator actions.

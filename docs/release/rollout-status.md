# Linux x86-64 release rollout status

Status reflects inspected tags, GitHub releases, workflow results, and pull
request state for the release rollout.

| Repository | Status | Observed evidence | Remaining action |
|---|---|---|---|
| Proteus | Released `v0.1.1` | Tag and release assets verified; shared release workflow merged and pinned by component callers | None |
| Telemachy | Released `v0.1.0` | Release assets verified | PyPI publish blocked: trusted-publisher exchange returns `invalid-publisher` for `environment: pypi` |
| Keystone | Released `v0.1.1` | Tag release workflow succeeded; 23 assets verified (DEB/RPM/TGZ/ZIP, manifest, SBOM, SHA256SUMS). Release Please config fixed in #709; next release PR #710 opened | Review the automated release PR for the next version |
| Mnemosyne | Released `v3.2.0` | Release assets verified | None |
| Myrmidons | Released `v0.1.0` | Release assets verified | None |
| Hermes | Released `v0.2.0` | Release assets verified | None |
| Agamemnon | Released `v0.2.0` | GitHub release assets verified; tag workflow built and published `ghcr.io/homericintelligence/agamemnon-server:v0.2.0` | PyPI publish blocked: trusted-publisher exchange returns `invalid-publisher` for `environment: pypi` |
| Nestor | Released `v0.1.0` | Release recorded | None |
| Argus | Released `v0.3.0` | PRs #677, #679, and #678 merged; tag release succeeded with `argus-exporter-v0.3.0.tar.gz` and `.sha256` | None |
| AchaeanFleet | Released `v0.1.0` | Release recorded; references-only component | None |
| Charybdis | Released `v0.1.1` | Tag release workflow succeeded; amd64/arm64 archives and SHA-256 sidecars verified | None |
| Scylla | Existing `v0.1.0` release | PR #2129 is updated and queued; PR #2130 prepares `v0.2.0` | Merge #2129 and #2130, then cut `v0.2.0` and verify its CI-image scan and release assets |
| Athena | Existing `v0.7.2` release | Release assets verified; plugin release path retained because the Actions allowlist blocks external reusable workflows | None |
| Odysseus | Installer release pending | Top-level installer workflow and component configuration merged; all 15 component release asset checks pass | Cut the signed `v0.5.0` tag and verify the installer release assets |
| Odyssey | `v0.3.3` tag launched | `v0.3.2` release assets verified (`odyssey-0.3.2-py3-none-any.whl`, `.conda`, `.mojopkg`, `BUILD_MANIFEST.txt`, `checksums.txt`); #5875 fixed the wheel version and SBOM upload permission; PR #5872 updated for the Linux x86-64 wheel/source-archive path | Wait for the `v0.3.3` release and #5872 checks; verify the SBOM asset, then merge #5872 |
| Hephaestus | Released `v0.14.1` | Release assets verified | None |

## Verification evidence

- **Release tags:** component tags are signed and point to merged `main` commits.
- **Release assets:** checked through GitHub release metadata for all 15
  components in the root installer configuration; each component has usable
  assets or is configured as references/allow-empty.
- **Workflow results:** inspected the Keystone, Charybdis, Agamemnon, Argus, and
  Odyssey tag-release runs. Failures were recorded and fixed forward; no tag was
  moved to repair a release.
- **Blocked external configuration:** PyPI trusted publishers for Agamemnon and
  Telemachy reject the workflow's OIDC claims with `invalid-publisher`. These
  require PyPI project configuration outside the repositories.

## Manual release procedure

1. Bump the repository's authoritative version sources and update its changelog.
2. Merge the change through the repository's normal review and merge queue.
3. Create a signed tag matching the release pattern on the merged commit.
4. Confirm the tag workflow publishes the release, all expected assets and image
   digests, and the final readback verification.
5. Do not move a tag to repair a release. Fix forward with a new tag.

## Known boundaries

- PyPI Trusted Publishing rejects reusable workflows as the publisher. Repos
  that publish to PyPI keep a same-repository `publish-pypi` job that consumes
  the shared workflow's `linux-x86-pypi-*` artifacts.
- Keystone's Release Please uses `GITHUB_TOKEN`, so it calls the shared
  workflow directly with `existing_release: true`; the repository setting that
  allows Actions to create pull requests is enabled and the next release PR was
  created automatically.
- Scylla keeps its tag publisher and adds the shared packaging dry-run on
  PR/main; the duplicate `release` job in `_required.yml` was resolved in #2129
  so required checks report again.
- Odysseus Fleet web keeps its loopback-only HTTP listener; the container smoke
  test runs inside the container network namespace.

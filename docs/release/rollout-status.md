# Linux x86-64 release rollout status

Status reflects inspected tags, GitHub releases, workflow results, and pull
request state for the release rollout.

| Repository | Status | Observed evidence | Remaining action |
|---|---|---|---|
| Proteus | Released `v0.1.1` | Tag and release assets verified; shared release workflow merged and pinned by component callers | None |
| Telemachy | Released `v0.1.0` | Release assets verified | PyPI publish blocked: trusted-publisher exchange returns `invalid-publisher` for `environment: pypi` |
| Keystone | Released `v0.1.3` | `v0.1.2` failed to attach assets because release-please published the release before upload; fixed forward in #713, #714, and #715. `v0.1.3` release-please tag on merged commit `c58f4a8`; Release Please run 52345821130 succeeded and 23 assets verified with `sha256sum -c` | None (`v0.1.2` remains published with no assets; published releases are immutable) |
| Mnemosyne | Released `v3.3.0` | 48 skill PRs merged (24 new skills and 24 amended skills); signed tag `v3.3.0` on merged commit `131da6d`; `Release (Linux x86-64)` run 52453024866 succeeded; assets `mnemosyne-skills-3.3.0.tar.gz`, `release-manifest.json`, and `SHA256SUMS` verified with `sha256sum -c` | None |
| Myrmidons | Released `v0.1.0` | Release assets verified | None |
| Hermes | Released `v0.2.0` | Release assets verified | None |
| Agamemnon | Released `v0.2.0` | GitHub release assets verified; tag workflow built and published `ghcr.io/homericintelligence/agamemnon-server:v0.2.0` | PyPI publish blocked: trusted-publisher exchange returns `invalid-publisher` for `environment: pypi` |
| Nestor | Released `v0.1.0` | Release recorded | None |
| Argus | Released `v0.3.0` | PRs #677, #679, and #678 merged; tag release succeeded with `argus-exporter-v0.3.0.tar.gz` and `.sha256` | None |
| AchaeanFleet | Released `v0.1.0` | Release recorded; references-only component | None |
| Charybdis | Released `v0.1.1` | Tag release workflow succeeded; amd64/arm64 archives and SHA-256 sidecars verified | None |
| Scylla | Released `v0.2.2` | Signed tag `v0.2.2` on a merged commit; release assets `scylla-0.2.2-py3-none-any.whl`, `scylla-0.2.2.tar.gz`, and `SHA256SUMS` verified with `sha256sum -c`; `Release` run 51674748500 failed only in `publish-pypi` | PyPI publish blocked: trusted-publisher exchange returns `invalid-publisher` for `environment: pypi` |
| Athena | Existing `v0.7.2` release | Release assets verified; plugin release path retained because the Actions allowlist blocks external reusable workflows | None |
| Odysseus | Released `v0.5.3` | Signed tag `v0.5.3` on merged commit `54ae4b4`; `Release` run 52454233188 succeeded; assets `odysseus-installer-0.5.3.tar.gz`, `.sha256`, `release-manifest.json`, and `SHA256SUMS` verified; installer `--check` passed for 15 components; manifest includes Mnemosyne `v3.3.0` | None |
| Odyssey | Released `v0.3.3` | Release assets verified (`odyssey-0.3.3-py3-none-any.whl`, `odyssey-0.3.3-hb0f4dca_0.conda`, `odyssey.mojopkg`, `BUILD_MANIFEST.txt`, `checksums.txt`); #5876 fixed draft-release and SBOM upload ordering for future releases | None (`v0.3.3` has no SBOM asset; fixed for future releases in #5876) |
| Hephaestus | Released `v0.14.1` | Release assets verified | None |

## Verification evidence

- **Release tags:** component tags point to merged `main` commits. Manual tags
  are signed; the Keystone release-please tags `v0.1.2` and `v0.1.3` are
  lightweight tags created by the GitHub API.
- **Release assets:** checked through GitHub release metadata for all 15
  components in the root installer configuration; each component has usable
  assets or is configured as references/allow-empty.
- **Workflow results:** inspected the Keystone, Charybdis, Agamemnon, Argus,
  Odyssey, Scylla, Mnemosyne v3.3.0, and Odysseus v0.5.3 tag-release runs.
  Keystone `v0.1.2` failed in `publish-release` with HTTP 422 because the
  release was already published and immutable; #713, #714, and #715 fixed
  forward so `v0.1.3` succeeded. No tag was moved to repair a release.
- **Blocked external configuration:** PyPI trusted publishers for Agamemnon,
  Telemachy, and Scylla reject the workflow's OIDC claims with
  `invalid-publisher`. These require PyPI project configuration outside the
  repositories.

## Manual release procedure

1. Bump the repository's authoritative version sources and update its changelog.
2. Merge the change through the repository's normal review and merge queue.
3. Create a signed tag matching the release pattern on the merged commit
   (manual flow; Keystone's release-please flow tags automatically).
4. Confirm the tag workflow publishes the release, all expected assets and image
   digests, and the final readback verification.
5. Do not move a tag to repair a release. Fix forward with a new tag.

## Known boundaries

- PyPI Trusted Publishing rejects reusable workflows as the publisher. Repos
  that publish to PyPI keep a same-repository `publish-pypi` job that consumes
  the shared workflow's `linux-x86-pypi-*` artifacts.
- Keystone's Release Please creates draft releases with forced tag creation;
  its workflow adopts the draft, uploads and verifies assets through Proteus,
  then publishes it. Published releases are immutable, so `v0.1.2` (#710)
  remains assetless; `v0.1.3` is the first release with the complete asset set.
  The Keystone release-please tags are lightweight API-created tags.
- Scylla keeps its tag publisher and adds the shared packaging dry-run on
  PR/main; the duplicate `release` job in `_required.yml` was resolved in #2129
  so required checks report again.
- Odysseus Fleet web keeps its loopback-only HTTP listener; the container smoke
  test runs inside the container network namespace.

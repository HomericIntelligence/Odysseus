# Linux x86-64 release rollout status

Status is recorded from inspected repository state and CI evidence. A repository
is **implemented** only after its release config, caller workflow, and local or
CI dry-run evidence are present.

| Repository | Status | Evidence | Remaining operator action |
|---|---|---|---|
| Proteus | Shared workflow merged; dynamic version support in PR #280 | PRs #273, #274, #275, #276 and #279 merged; `tests/unit/test_release_tooling.py` (44 tests) and `package-linux-x86` dry-run green | Merge PR #280; protected tag/environment setup; cut a real tag |
| Telemachy | Merged | PR #378 merged: shared sdist/wheel release, same-repository PyPI OIDC publish job, changelog contract check | Cut v0.1.0 tag after changelog/version promotion |
| Keystone | PR #706 | Shared x86-64 CPack DEB/RPM/TGZ/ZIP build, static development package smoke install, and release-please `workflow_call` adoption | Merge PR; configure `release` environment; release-please tag |
| Mnemosyne | Merged | PR #4363 merged: shared portable skills archive release with contract validation | Cut next version tag |
| Myrmidons | Merged | PR #800 merged: shared portable dataset snapshot release with smoke verification | Cut next version tag |
| Hermes | Merged | PR #787 merged: shared Python distribution release; GHCR image remains tag-published by publish.yml with provenance | Cut next version tag |
| Agamemnon | PR #540 | Shared Python package + `linux/amd64` image release; old tag-only publishers removed | Merge PR; verify PyPI trusted publisher still matches `python-client-release.yml` / `pypi` env; cut tag |
| Nestor | PR #178 | Shared `linux/amd64` `nestor-agent` image release with clean-install health smoke; manual/tag publishing removed from docker-publish.yml while required dry-run checks remain | Merge PR; cut tag |
| Argus | PR #679 | Shared exporter-bundle packaging dry-run; existing tag release retained for exporter bundle and Atlas image | Merge PR; cut tag |
| AchaeanFleet | PR #853 | Shared OCI dry-run for base-independent images; existing tag matrix retained for vessels with local bases | Merge PR; cut tag |
| Charybdis | PR #396 | Shared x86-64 CLI archive dry-run; existing multi-arch container/provenance tag release retained | Merge PR; cut tag |
| Scylla | PR #2131 | Shared wheel/sdist packaging dry-run; tag release attaches smoke-installed distributions and SHA256SUMS while retaining PyPI OIDC policy; also repairs the duplicate required `release` job that was causing required-workflow startup failures | Merge PR; cut tag |
| Athena | Blocked by repository policy | PR #447 closed: Athena's Actions allowlist blocks external Proteus reusable workflows (`startup_failure`, empty `referenced_workflows`). Existing signed-tag, plugin-release, and npm provenance path retained | Do not change allowlist without an explicit policy decision; cut tag with existing release.yml |
| Odysseus | PR #558 | Release contract/runbook, Fleet web `linux/amd64` image, shared tag release path, preserved canonical `release` dry-run, updated workflow permission contract test | Merge PR; cut tag |
| Odyssey | PR #5872 | Platform-tagged `manylinux_2_39_x86_64` wheel with version sync and smoke install; source-archive packaging dry-run; existing tag release retained | Merge PR; cut tag and verify Mojo release job |
| Hephaestus | PR #3983 | Shared packaging dry-run using command-derived dynamic versions; wheel/sdist x86-64 install smoke; existing protected PyPI/docs tag release retained | Merge PR after Proteus #280; repin to merged Proteus SHA; cut tag |

## Manual release procedure

1. Bump the repository's authoritative version sources and update its changelog.
2. Merge the change through the repository's normal review and merge queue.
3. Create a protected tag matching the release pattern on the merged commit.
4. Confirm the tag workflow publishes the draft, all expected assets and image
   digests, and the final readback verification.
5. Do not move a tag to repair a release. Fix forward with a new tag.

## Known boundaries

- PyPI Trusted Publishing rejects reusable workflows as the publisher. Repos
  that publish to PyPI keep a same-repository `publish-pypi` job that consumes
  the shared workflow's `linux-x86-pypi-*` artifacts.
- Release-please creates tags/releases with `GITHUB_TOKEN`, which cannot trigger
  a separate `push.tags` workflow. Keystone therefore invokes the shared
  workflow with `workflow_call` and `existing_release: true`.
- Repos with existing policy gates that assert their legacy tag workflow shape
  (Scylla, Athena, Charybdis, AchaeanFleet, Argus, Odyssey, Hephaestus) keep
  their tag publisher and add the shared packaging dry-run on PR/main.
- Real tag creation, environment protection, and protected-tag rulesets remain
  operator actions; no tag or published release is created by this rollout.

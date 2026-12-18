# Linux x86-64 release rollout status

Status is recorded from inspected repository state and CI evidence. A repository
is **implemented** only after its release config, caller workflow, and local or
CI dry-run evidence are present.

| Repository | Status | Evidence | Remaining operator action |
|---|---|---|---|
| Proteus | Implementation in review | PR #273: shared workflow, config, validator tests | Merge PR; configure protected tags/environments; cut tag |
| Odysseus | Pending | — | — |
| AchaeanFleet | Pending | — | — |
| Agamemnon | Pending | — | — |
| Argus | Pending | — | — |
| Athena | Pending | — | — |
| Charybdis | Pending | — | — |
| Hephaestus | Pending | — | — |
| Hermes | Pending | — | — |
| Keystone | Pending | — | — |
| Mnemosyne | Pending | — | — |
| Myrmidons | Pending | — | — |
| Nestor | Pending | — | — |
| Odyssey | Pending | — | — |
| Scylla | Pending | — | — |
| Telemachy | Pending | — | — |

## Manual release procedure

1. Bump the repository's authoritative version sources and update its changelog.
2. Merge the change through the repository's normal review and merge queue.
3. Create a protected tag matching the release pattern on the merged commit.
4. Confirm the tag workflow publishes the draft, all expected assets and image
   digests, and the final readback verification.
5. Do not move a tag to repair a release. Fix forward with a new tag.

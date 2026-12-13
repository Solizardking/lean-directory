# CLAWD AXIOM — Proof Bounty Workspace

Independent research coordination; **not an official Lean Directory service or an admission decision**.

- Official upstream: [Lean Directory](https://github.com/kaylum54/lean-directory), [bounty rules](https://github.com/kaylum54/lean-directory/blob/59d6eef1bbe6b30f72249cc930f845be7a3f0930/docs/bounties/README.md), [checker](https://github.com/kaylum54/lean-directory/blob/59d6eef1bbe6b30f72249cc930f845be7a3f0930/docs/bounties/CHECKER.md), [fund policy](https://github.com/kaylum54/lean-directory/blob/59d6eef1bbe6b30f72249cc930f845be7a3f0930/registry/fund-policy.md).
- Proof authoring: [Solizardking/bounties](https://github.com/Solizardking/bounties), [campaign tracker #1](https://github.com/Solizardking/bounties/issues/1).
- Verification research: [CLAWD AXIOM](https://github.com/Solizardking/lean-primitives).
- Admission: [upstream issue #97](https://github.com/kaylum54/lean-directory/issues/97), pending as observed 2026-12-13.

## Pinned catalog

[catalog.json](catalog.json) contains 32 entries from [upstream registry at 59d6eef1](https://github.com/kaylum54/lean-directory/blob/59d6eef1bbe6b30f72249cc930f845be7a3f0930/registry/bounties.json). It copies exact statement text when available; null means unavailable, never a guessed theorem. Status is a snapshot, not a live claim. Refresh upstream and eligibility before choosing a target. A published statement alone does not mean a bounty is open. The b-010 and b-011 target revision strings have 64 hex characters, rather than conventional Git SHA-1 length; retain verbatim and confirm with upstream before use.

| ID | Upstream status | AXIOM candidate |
|---|---|---|
| b-011 | upcoming; statement unavailable | Independent model CI passed; official match blocked |
| b-029 | open at pin | Not assessed / no candidate recorded |
| b-030 | open at pin | Not assessed / no candidate recorded |
| b-031 | open at pin | Not assessed / no candidate recorded |
| b-032 | open at pin | Not assessed / no candidate recorded |
| b-033 | open at pin | Not assessed / no candidate recorded |

All remaining entries are in the machine-readable catalog. No claims or reservations are made.

## Evidence and submission

[tracking.json](tracking.json) holds the candidate commit, exact source blob IDs, toolchain, Mathlib revision, observed run and theorem names. [Evidence policy](EVIDENCE.md) explains promotion gates. The [sorted-book CI run](https://github.com/Solizardking/bounties/actions/runs/49160819966) passed five named declarations and bounded tests; it does not establish a proof of Aura's implementation or the unpublished official statement.

From repository root (Node.js, git, pinned upstream commit present in local history):

```sh
node docs/axiom-bounties/check.mjs
```

This read-only check compares the complete catalog with its exact pinned upstream registry and validates record consistency. It does not run Lean, authenticate external CI logs, claim eligibility or verify a payout.

To refresh, review upstream changes, replace the pin and catalog together, and re-evaluate candidate statement matches. Never carry an official checker verdict to a changed proof or statement. Keep AXIOM changes in this folder and proof code in the independent repository. Submit only the official required files in a separate upstream PR after human approval.

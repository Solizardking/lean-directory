# Working on Lean Directory proof bounties

Start with the [live bounty index](https://lean.directory/bounties.md), then read
the exact brief for the chosen ID and the [fund policy](../../registry/fund-policy.md).

Beta first: the first batch of bounties is worked by an approved beta cohort, applied for with the form at lean.directory/bounties#beta; the bounties open to everyone on a date announced on /fund.

An open PR or a proof in review reserves nothing. The first passing proof wins
under the published rules. A proof in the fair-share queue can be overtaken for 72 hours.

1. Check out the pinned source and use the toolchain and package directory in
   the brief. Do not edit the target repository to make the proof pass.
2. Prove the exact theorem with the same name, binders, hypotheses and conclusion.
   Use only the listed standard axioms. No proof holes or native trust.
3. Run `npx lean-solana bounty list`: if it exits non-zero or prints `Unknown`,
   check by hand with `lake env lean Proof.lean` and `#print axioms`. Otherwise
   run `npx lean-solana bounty check <id>`.
4. Get the user's payout address and permission to submit. Use the brief's
   PR format and include only `bounties/<id>/Proof.lean` and
   `bounties/<id>/PAYOUT.txt`.

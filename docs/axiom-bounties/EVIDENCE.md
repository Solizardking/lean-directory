# Evidence and submission gates

1. Discover: record upstream registry revision, registry blob, bounty ID, exact statement (including imports), target repository and commit, package directory and toolchain. Null is unavailable. Recheck the current upstream status and policy. Confirm unusual revision values with upstream.
2. Prepare: develop independently in the bounties repository. Pin candidate commit and source blobs. Bounded testing is not a proof.
3. Model check: record successful Lean build, declared theorem names, toolchain, dependency lock, CI run and axiom audit. Only propext, Classical.choice and Quot.sound are accepted for the recorded model. CI logs are evidence, not an independent signed certificate.
4. Official match: compare the exact published statement and target revision; no changed hypotheses, assumptions, conclusions or substitutions. The official checker is authoritative for structural type equality and kernel replay. Use its documented process at the pinned upstream revision, then recheck against current upstream.
5. Independent review: reproduce the candidate at the same commit, retain logs and dependency lock, and obtain HADES evidence if available. Do not conflate independent replay, AXIOM review and upstream acceptance.
6. Submission: verify open status and eligibility (including beta restrictions, target ownership and solver caps); obtain approval for submission and payout address. Use only the two files required by upstream. Never add credentials or wallet secrets. An open PR reserves nothing.
7. Acceptance: record upstream PR URL, proof and statement SHA-256, checker verdict and its exact candidate head, signed receipt if provided, and payout transaction only when confirmed. No local status constitutes an upstream verdict.

Status dimensions are separate: proof_status, official_statement_match, official_checker, independent_replay, hades, and submission.state. No automatic submission, signing, payment, exploit execution or deployment. Missing evidence stays pending. The workspace is public; do not include private research or credentials.

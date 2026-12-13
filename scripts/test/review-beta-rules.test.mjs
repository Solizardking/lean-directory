// Money review of beta-rules 49dd88f (BETA_PERIOD; b-001, b-003 to b-006 paused): signing, ranking, reopening and the
// bot comment. Each test fails on 49dd88f and names one finding (BR-n) of the beta-rules money review of 12 Dec 2026.
// GitHub, the raw files and the chain are stubbed; nothing here touches the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keygen, loadCheckerKey, signRecord, recordFromGitHub, earlierOpen } from '../sign-verdict.mjs';
import { pickWinner } from '../check-bounty.mjs';
import { render, standing } from '../bounty-comment.mjs';
import { BETA_PERIOD } from '../../registry/bounties.mjs';
import { sha256Hex, MAINNET } from '../../packages/x402-payout/src/order.mjs';

const ROOT = join(import.meta.dirname, '..', '..');
const REGISTRY = JSON.parse(readFileSync(join(ROOT, 'registry', 'bounties.json'), 'utf8'));
const B1 = REGISTRY.bounties.find((b) => b.id === 'b-001');
const OPEN = { ...B1, status: 'open', reward_ldr: '1500' }; // b-001 as it would be once reopened and funded
const bounties = { bounties: [OPEN] };
const PROOF = B1.statement.replace(/sorry\s*$/, 'exact trivial_proof_placeholder\n');
const PAY_TO = '9tcoiUim24CRXkuNNziNU8S9pF9oANA2uV5Xs1Lu1vQu';
const okPayTo = async () => ({ ok: true });
const DAY = 86_400_000;

async function withKey(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'beta-review-'));
  try { const path = join(dir, 'checker.key'); await keygen(path); return await fn(await loadCheckerKey(path)); } finally { rmSync(dir, { recursive: true, force: true }); }
}
const record = async (over) => ({
  bounty: 'b-001', proofSha256: await sha256Hex(new TextEncoder().encode(PROOF)), proofUrl: `https://raw.githubusercontent.com/kaylum54/lean-directory/${'c'.repeat(40)}/bounties/b-001/Proof.lean`,
  commit: 'c'.repeat(40), payTo: PAY_TO, network: MAINNET, checkedAt: '2026-12-13T10:00:00Z', ...over,
});

// ---------------------------------------------------------------- BR-2: flipping BETA_PERIOD mid-flight

// Two cohort members' proofs, both pushed and signed during the beta. The first is from an account 2 days old: under the
// beta rules (fund-policy.md dated decision, COHORT-STATUS.md) it is the winner, and the bot told its author so.
const young = { pr: 5, userId: 501, login: 'early', payTo: 'addr-early', pushedAt: '2026-12-13T08:00:00Z', accountCreatedAt: '2026-12-11T00:00:00Z', ok: true };
const old = { pr: 6, userId: 4242, login: 'later', payTo: 'addr-later', pushedAt: '2026-12-13T09:00:00Z', accountCreatedAt: '2025-01-01T00:00:00Z', ok: true };

test('BR-2a: flipping BETA_PERIOD to false before the payout moves an in-flight win from the earliest beta proof to a later one', () => {
  assert.equal(BETA_PERIOD, true);
  assert.equal(pickWinner({ submissions: [young, old], now: Date.parse('2026-12-14T00:00:00Z') }).winner.pr, 5, 'the beta-period winner');
  // The public program opens on 20 Dec; the payout for this bounty was held (fair-share queue, an earlier pull request
  // awaiting --over, a pending reconcile) and runs after the flip, on the same signed data.
  const after = pickWinner({ submissions: [young, old], now: Date.parse('2026-12-20T12:00:00Z'), beta: false });
  assert.equal(after.winner?.pr, 5, `a proof pushed during the beta was re-judged by rule 10 at payment: winner #${after.winner?.pr}, #5 is "${after.ranked.find((r) => r.pr === 5).reason}"`);
});

test('BR-2b: after the flip, an outsider whose proof was pushed during the beta (cohort only) is signed with --open and outranks the beta winner', () => withKey(async (key) => {
  const rec = await record({ pr: 4, userId: 777, login: 'outsider', pushedAt: '2026-12-13T07:00:00Z', accountCreatedAt: '2024-01-01T00:00:00Z' });
  // sign-verdict --open after the flip: cohort null, beta false.
  const signed = await signRecord({ record: rec, bounties, key, reviewed: '4', cohort: null, payToCheck: okPayTo, beta: false }).catch((e) => e);
  if (signed instanceof Error) return; // refused: fine
  // Signed: it must at least not outrank proofs pushed while it could not be paid (rank from the public opening, as a
  // commit pushed before a bounty opens ranks from the opening).
  const r = pickWinner({ submissions: [{ ...signed, ok: true }, young, old], now: Date.parse('2026-12-20T12:00:00Z'), beta: false });
  assert.notEqual(r.winner?.pr, 4, `signed #4 (outside the cohort, pushed ${signed.pushedAt}, during the beta) and it now wins over the beta-period proofs`);
}));

// ---------------------------------------------------------------- BR-3: reopening a paused bounty

test('BR-3a: the bot promises paused pull requests a re-check on reopen, but no workflow re-checks them when the registry changes', () => {
  const body = render({ repo: 'kaylum54/lean-directory', runId: 1, pr: 23, sha: 'a'.repeat(40), bounty: { id: 'b-001', status: 'upcoming', commit: B1.commit, statementSha256: 'b'.repeat(64), bountySha256: 'e'.repeat(64) }, gate: 'failure', target: null, audit: 'failure', verdict: null, standing: { kind: 'failing' } });
  assert.match(body, /checked again when the bounty reopens/);
  // A job re-run reuses the run's original base commit (the registry that said "upcoming"), so only a new pull_request
  // event can re-check: a push (which gives the proof a new push time and loses its place) or a close and reopen.
  // Fixer's note (12 Dec): the re-check is Kay closing and reopening each pull request with his own gh login (the private
  // reopen script), not a workflow trigger. A close and reopen by the Actions token fires no workflow, and a dispatch or
  // schedule run is not a pull_request event, so sign-verdict's bountyJobs would never count it. What must hold is that
  // a pull request whose last audit predates the reopening is undecided: it blocks a later winner until re-checked.
  const dir = join(ROOT, '.github', 'workflows');
  const checkers = readdirSync(dir).map((f) => [f, readFileSync(join(dir, f), 'utf8')]).filter(([, y]) => /check-bounty\.mjs (gate|stage)/.test(y));
  assert.ok(checkers.length >= 2, 'the gate and audit workflows');
  assert.ok(checkers.every(([, y]) => /types: \[[^\]]*reopened/.test(y)), 'a reopened pull request runs the gate and audit again');
  const api = (path) => {
    if (path.startsWith('repos/kaylum54/lean-directory/pulls?')) return path.includes('page=1') ? [{ number: 23, head: { sha: '3'.repeat(40) }, user: { id: 4242 } }] : [];
    if (path.endsWith('/pulls/23/files?per_page=100')) return [{ filename: 'bounties/b-001/Proof.lean' }];
    if (path.includes('/check-suites')) return { check_suites: [{ head_sha: '3'.repeat(40), created_at: '2026-12-11T07:00:00Z' }] };
    if (path.includes('/actions/runs')) return { workflow_runs: [{ path: '.github/workflows/verify-bounty.yml', event: 'pull_request', head_sha: '3'.repeat(40), check_suite_id: 1 }] };
    // Failed during the pause ("upcoming, not open").
    if (path.includes('/check-runs')) return { check_runs: [{ name: 'audit', check_suite: { id: 1 }, app: { slug: 'github-actions' }, status: 'completed', conclusion: 'failure', started_at: '2026-12-12T07:01:00Z' }] };
    if (path.startsWith('repos/kaylum54/lean-beta-cohort/collaborators')) return [{ id: 4242 }];
    throw new Error(`unexpected ${path}`);
  };
  const later = { bounty: 'b-001', pr: 40, userId: 4242, pushedAt: '2026-12-21T08:00:00Z' };
  assert.deepEqual(earlierOpen({ record: later, api, reopened: '2026-12-20T00:00:00Z' }), [23], 'a proof that failed only because the bounty was paused is skipped, so a later one is paid');
});

test('BR-3b: a passing audit from before the pause is signed after the bounty reopens at a new pin, without a re-check', async () => {
  const SHA = 'd'.repeat(40);
  const api = (path) => {
    if (path === 'repos/kaylum54/lean-directory/pulls/40') return { state: 'open', base: { ref: 'main', sha: 'b'.repeat(40) }, head: { sha: SHA }, user: { id: 4242, login: 'solver' }, created_at: '2026-12-11T08:00:00Z' };
    if (path === `repos/kaylum54/lean-directory/compare/${'b'.repeat(40)}...${SHA}`) return { files: ['bounties/b-001/PAYOUT.txt', 'bounties/b-001/Proof.lean'].map((filename) => ({ filename, status: 'added' })) };
    if (path === 'user/4242') return { created_at: '2025-01-01T00:00:00Z' };
    if (path.includes('/check-suites')) return { check_suites: [{ head_sha: SHA, created_at: '2026-12-11T09:00:00Z' }] };
    if (path.includes('/actions/runs')) return { workflow_runs: [{ path: '.github/workflows/verify-bounty.yml', event: 'pull_request', head_sha: SHA, check_suite_id: 1 }, { path: '.github/workflows/verify-bounty-gate.yml', event: 'pull_request_target', head_sha: SHA, check_suite_id: 2 }] };
    // Both jobs passed on 11 Dec, against b-001 as it was then (open, the old pin).
    if (path.includes('/check-runs')) return { check_runs: ['audit', 'gate'].map((name, i) => ({ name, check_suite: { id: i + 1 }, app: { slug: 'github-actions' }, conclusion: 'success', started_at: '2026-12-11T09:01:00Z', completed_at: '2026-12-11T09:40:00Z' })) };
    throw new Error(`unexpected ${path}`);
  };
  const fetchImpl = async (u) => (u.endsWith('/Proof.lean') ? new Response(PROOF) : new Response(`${PAY_TO}\n`));
  // Reopened on 20 Dec with the target repaired: a new pinned commit, the same statement text.
  const reopened = { bounties: [{ ...OPEN, commit: 'f'.repeat(40), reopened: '2026-12-20T00:00:00Z' }] };
  const r = await recordFromGitHub({ pr: 40, bounties: reopened, api, fetchImpl, payToCheck: okPayTo }).catch((e) => e);
  assert.ok(r instanceof Error, 'a record was built from an audit that ran against the pre-pause entry (old pin), so the proof was never checked against the target it is paid for');
});

// ---------------------------------------------------------------- BR-4, BR-5: what the bot comment tells solvers

test('BR-4: during the beta the bot calls an outsider\'s proof "eligible" and tells the cohort member behind it that it is ahead', () => {
  const outsider = { pr: 5, userId: 777, login: 'outsider', pushedAt: '2026-12-13T07:00:00Z', accountCreatedAt: '2026-12-10T00:00:00Z', ok: true };
  const member = { pr: 7, userId: 4242, login: 'member', pushedAt: '2026-12-13T08:00:00Z', accountCreatedAt: '2025-01-01T00:00:00Z', ok: true };
  const now = Date.parse('2026-12-13T09:00:00Z');
  const d = (pr, st) => ({ repo: 'kaylum54/lean-directory', runId: 1, pr, sha: 'a'.repeat(40), bounty: { id: 'b-001', status: 'open', commit: B1.commit, statementSha256: 'b'.repeat(64), bountySha256: 'e'.repeat(64) }, gate: 'success', target: 'success', audit: 'success', verdict: { ok: true, id: 'b-001', checks: ['target_artifact', 'payout', 'header', 'forbidden', 'axioms', 'type', 'replay'].map((name) => ({ name, ok: true })), record: { statementSha256: 'b'.repeat(64), bountySha256: 'e'.repeat(64) } }, standing: st });
  const toOutsider = render(d(5, standing([outsider, member], 5, now)));
  const toMember = render(d(7, standing([outsider, member], 7, now)));
  assert.doesNotMatch(toOutsider, /earliest passing eligible proof/, 'an account outside the cohort (and 3 days old) is told its proof is eligible');
  assert.doesNotMatch(toMember, /Pull request 5 is ahead/, 'the cohort member, who is the only payable proof, is told an outsider is ahead');
});

test('BR-5: a paid or withdrawn bounty\'s pull requests are told they are checked again "when the bounty reopens"', () => {
  for (const status of ['paid', 'withdrawn']) {
    const body = render({ repo: 'kaylum54/lean-directory', runId: 1, pr: 70, sha: 'a'.repeat(40), bounty: { id: 'b-001', status, commit: B1.commit, statementSha256: 'b'.repeat(64), bountySha256: 'e'.repeat(64) }, gate: 'failure', target: null, audit: null, verdict: null, standing: { kind: 'failing' } });
    assert.doesNotMatch(body, /checked again when the bounty reopens/, `${status}: a spent reward account never reopens under this id (mainnet.mjs spent(): "a reopened bounty needs a new id")`);
  }
});

// ---------------------------------------------------------------- BR-6: outsiders block the auto payout

test('BR-6: during the beta an outsider\'s earlier passing pull request, which can never be signed, blocks the cohort winner in preflight and auto', () => {
  const api = (path) => {
    if (path.startsWith('repos/kaylum54/lean-directory/pulls?')) return path.includes('page=1') ? [{ number: 5, head: { sha: '5'.repeat(40) }, user: { id: 777, login: 'outsider' } }, { number: 7, head: { sha: '7'.repeat(40) }, user: { id: 4242, login: 'member' } }] : [];
    if (path.endsWith('/pulls/5/files?per_page=100')) return [{ filename: 'bounties/b-001/Proof.lean' }, { filename: 'bounties/b-001/PAYOUT.txt' }];
    if (path.includes(`/commits/${'5'.repeat(40)}/check-suites`)) return { check_suites: [{ head_sha: '5'.repeat(40), created_at: '2026-12-13T07:00:00Z' }] };
    if (path.includes('/actions/runs')) return { workflow_runs: [{ path: '.github/workflows/verify-bounty.yml', event: 'pull_request', head_sha: '5'.repeat(40), check_suite_id: 1 }] };
    if (path.includes('/check-runs')) return { check_runs: [{ name: 'audit', check_suite: { id: 1 }, app: { slug: 'github-actions' }, status: 'completed', conclusion: 'success', started_at: '2026-12-13T07:01:00Z' }] };
    if (path.startsWith('repos/kaylum54/lean-beta-cohort/collaborators')) return [{ id: 4242 }];
    throw new Error(`unexpected ${path}`);
  };
  const winner = { bounty: 'b-001', pr: 7, userId: 4242, pushedAt: '2026-12-13T08:00:00Z' };
  // auto calls preflight without --over, so a non-empty list refuses the payout on every run until Kay pays by hand.
  assert.deepEqual(earlierOpen({ record: winner, api }), [], 'during the beta #5 (outside the cohort) can never be signed, yet it is an undecided earlier proof for ever');
});

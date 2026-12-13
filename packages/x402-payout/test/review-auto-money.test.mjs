// Money review of 97945d7 (auto payouts): reproductions that need no LiteSVM, against a fake mainnet.
// Report: the private review notes (AUTO-MONEY-REVIEW.md). Fixed in the commit after 97945d7; kept as regression tests.
//   node --test --test-concurrency=1 packages/x402-payout/test/review-auto-money.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSigner } from '@solana/kit';
import { getTokenEncoder, TOKEN_2022_PROGRAM_ADDRESS } from '@solana-program/token-2022';
import { VAULT } from '../src/mainnet.mjs';
import { rewardAccountFor, burnAccountFor, BURNED_MARK } from '../src/fund.mjs';
import { LDR_MINT } from '../src/facilitator.mjs';
import { MAINNET, memoFor } from '../src/order.mjs';
import { autoRun } from '../src/auto.mjs';

const R = 1_000_000n;
const SHA = 'a'.repeat(64);
const none = { __option: 'None' };
const some = (value) => ({ __option: 'Some', value });

/** b-001 paid on chain (confirmed, in the agent state) and its burn reserve still armed: the next run owes its burn. */
async function owedBurn() {
  const dir = mkdtempSync(join(tmpdir(), 'x402-review-lock-'));
  const [payout, sponsor] = await Promise.all([1, 2].map(() => generateKeyPairSigner()));
  const [ra, ba] = [await rewardAccountFor(VAULT, 'b-001'), await burnAccountFor(VAULT, 'b-001')];
  const sent = [];
  const chain = {
    async getAccount(a) {
      if (a !== ba) return null;
      return { owner: TOKEN_2022_PROGRAM_ADDRESS, data: getTokenEncoder().encode({ mint: LDR_MINT, owner: VAULT, amount: R, delegate: some(payout.address), state: 1, isNative: none, delegatedAmount: R, closeAuthority: some(BURNED_MARK), extensions: some([{ __kind: 'ImmutableOwner' }]) }) }; // a burn reserve as tx open leaves it
    },
    async txStatus(sig) {
      return sig === 'paysig' ? { found: true, err: null, logs: [`Program log: Memo (len 74): "${memoFor('b-001', SHA)}"`], tokenBalances: [{ address: ra, mint: LDR_MINT, pre: R, post: 0n }] } : { found: false };
    },
    async blockhash() { return { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 10n }; },
    async send(tx) { sent.push(tx); return 'burnsig'; },
  };
  const state = join(dir, 'agent-state.json');
  writeFileSync(state, JSON.stringify({ paid: { 'b-001': { proofSha256: SHA, payTo: VAULT, userId: 1, amount: String(R), sig: 'paysig', at: '2026-12-20T00:00:00Z' } }, pending: {} }));
  const s = {
    vault: VAULT, mint: LDR_MINT, network: MAINNET, origin: 'https://lean.directory', sponsor: sponsor.address, payout: payout.address, checkerPubkey: 'unused',
    verdictsUrl: 'https://verdicts.test/v.json', facilitatorUrl: 'https://lean.directory/x402/facilitator', caps: { perBounty: String(R), perMonth: String(R) },
    mainnetEnabled: true, auto: true, state, bounties: [], rehearsal: null, localVerdicts: null,
  };
  const run = () => autoRun({ s, chain, payout, sponsor, fetchImpl: async () => Response.json({ verdicts: [] }), github: () => [], log: () => {} });
  return { dir, s, sent, run, lock: `${state}.auto.lock` };
}

// Finding 2. A run that is killed (Task Scheduler's 30-minute ExecutionTimeLimit, a forced Windows Update restart, the
// battery dying) never reaches its finally, so `<state>.auto.lock` stays. Every later run refuses until Kay deletes it
// by hand, including the burn owed for a payout that already landed: the reserve stays armed for the hot key and the
// policy's "within 24 hours of the payout" passes unattended. The lock already records the holder's pid.
test('auto: a run lock left by a killed run (its pid no longer exists) does not stop the next run from burning what it owes', async () => {
  const w = await owedBurn();
  try {
    writeFileSync(w.lock, `${process.pid} ${new Date().toISOString()}\n`); // a live holder: still refused, as now
    assert.match((await w.run()).problems.join('\n'), /another run holds/);
    assert.equal(w.sent.length, 0);

    const dead = spawnSync(process.execPath, ['-e', '']).pid; // exited before spawnSync returned
    writeFileSync(w.lock, `${dead} 2026-12-20T03:00:00.000Z\n`);
    const r = await w.run();
    assert.deepEqual(r.problems, [], 'a lock whose holder is gone must not block every later run');
    assert.equal(w.sent.length, 1, 'the burn owed for the confirmed payout is sent');
    assert.equal(JSON.parse(readFileSync(w.s.state, 'utf8')).burned?.['b-001']?.sig, 'burnsig');
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

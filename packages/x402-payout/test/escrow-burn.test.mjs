// The matching burn for a payout made by the bounty escrow (programs/bounty-escrow) instead of the x402 rail: the burn
// reads a `payout` entry in registry/fund-spends.json carrying `escrowBounty`, and checks its release on chain. The
// fixture is the real 13 Dec 2026 mainnet release of b-rehearsal (4g3BYBzr...), burned under b-rehearsal-2 because
// b-rehearsal's own burn was spent on its 12 Dec x402 payout.
//   node --test --test-concurrency=1 test/escrow-burn.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSigner } from '@solana/kit';
import * as mainnet from '../src/mainnet.mjs';
import { LDR_MINT, VAULT } from '../src/facilitator.mjs';

const REL = JSON.parse(readFileSync(new URL('./fixtures/escrow-release-mainnet.json', import.meta.url), 'utf8'));
const ESCROW = 'VgcGtHzPR83hQ9Fq1BL3zDtq9M5SXoMEhhtBgnuTbRA';
const OTHER = 'BPFLoaderUpgradeab1e11111111111111111111111';
const PAID = 1_000_000n;
const entry = (o = {}) => ({ sig: REL.sig, date: '2026-12-13', kind: 'payout', bounty: 'b-rehearsal-2', escrowBounty: 'b-rehearsal', what: 'test', receipt: null, ...o });
const relTx = (o = {}) => ({ found: true, err: null, logs: [...REL.logs], tokenBalances: REL.tokenBalances.map((x) => ({ ...x, owner: null, pre: BigInt(x.pre), post: BigInt(x.post) })), ...o });

// The escrow program as deployed (ProgramData slot 480861109), for the deploy-pin check.
const PD_ADDR = 'SysvarRent111111111111111111111111111111111'; // any valid address stands in for the ProgramData account
const pinnedAccount = async (a) => {
  const enc = (await import('@solana/kit')).getAddressEncoder();
  if (a === 'VgcGtHzPR83hQ9Fq1BL3zDtq9M5SXoMEhhtBgnuTbRA') { const d = new Uint8Array(36); new DataView(d.buffer).setUint32(0, 2, true); d.set(enc.encode(PD_ADDR), 4); return { owner: 'BPFLoaderUpgradeab1e11111111111111111111111', data: d }; }
  if (a === PD_ADDR) { const d = new Uint8Array(45); const v = new DataView(d.buffer); v.setUint32(0, 3, true); v.setBigUint64(4, 480861109n, true); return { owner: 'BPFLoaderUpgradeab1e11111111111111111111111', data: d }; }
  return null;
};

function world(entries = [entry()], tx = relTx()) {
  const dir = mkdtempSync(join(tmpdir(), 'escrow-burn-'));
  const spends = join(dir, 'fund-spends.json');
  writeFileSync(spends, JSON.stringify({ entries }));
  const s = { vault: VAULT, mint: LDR_MINT, bounties: [], spends, state: join(dir, 'agent-state.json'), rehearsals: {} };
  const chain = { async txStatus(sig) { return sig === REL.sig ? tx : { found: false }; }, getAccount: pinnedAccount };
  return { s, chain };
}
const amount = ({ s, chain }, step = 'fund-burn', bounty = 'b-rehearsal-2') => mainnet.stepAmount(chain, s, step, bounty);

// Bug caught: the burn steps only knew x402 payouts, so an escrow payout could never get its rule-5 burn.
test('escrow burn: the real mainnet release backs both burn steps for exactly what it paid', async () => {
  const w = world();
  assert.equal(await amount(w, 'fund-burn'), PAID);
  assert.equal(await amount(w, 'burn'), PAID);
});

// Bug caught: a burn with no payout record at all.
test('escrow burn: no payout entry, or one for another burn id, is no payout', async () => {
  await assert.rejects(amount(world([])), /no confirmed payout/);
  await assert.rejects(amount(world([entry({ bounty: 'b-rehearsal-3' })])), /no confirmed payout/);
});

// Bug caught: trusting the ledger entry without the chain.
test('escrow burn: a missing or failed release transaction is refused', async () => {
  await assert.rejects(amount(world([entry()], { found: false })), /not a successful escrow release/);
  await assert.rejects(amount(world([entry()], relTx({ err: '{"InstructionError":[0,"Custom"]}' }))), /not a successful escrow release/);
  await assert.rejects(amount(world([entry()], relTx({ logs: [...REL.logs, 'Log truncated'] }))), /truncated/);
});

// Bug caught: any program can emit an identical "Program data:" line; only the pinned escrow's own top-level frame counts.
test('escrow burn: the event must come from the pinned escrow program\'s own frame', async () => {
  const swapped = REL.logs.map((l) => l.replaceAll(ESCROW, OTHER));
  await assert.rejects(amount(world([entry()], relTx({ logs: swapped }))), /no ldr_release_v1 event/);
  const nested = [`Program ${OTHER} invoke [1]`, ...REL.logs.map((l) => l.replace(/ invoke \[(\d+)\]$/, (_, d) => ` invoke [${Number(d) + 1}]`)), `Program ${OTHER} success`];
  // A release made by CPI is still the escrow's own event (money review F2): it backs its burn.
  assert.equal(await amount(world([entry()], relTx({ logs: nested }))), PAID);
  const forged = REL.logs.map((l) => (l.startsWith('Program data: ') ? 'Program log: success' : l));
  await assert.rejects(amount(world([entry()], relTx({ logs: forged }))), /no ldr_release_v1 event/, 'a user log line is never read as a frame');
  const data = REL.logs.find((l) => l.startsWith('Program data: '));
  const twice = REL.logs.flatMap((l) => (l === data ? [l, l] : [l]));
  await assert.rejects(amount(world([entry()], relTx({ logs: twice }))), /2 ldr_release_v1 events for/);
});

// Bug caught: an escrow someone else opened on the same program (their own funds, any bounty name) passing as ours.
test('escrow burn: the escrow must be the fund vault\'s, for the named bounty and the $LDR mint', async () => {
  await assert.rejects(amount(world([entry({ escrowBounty: 'b-rehearsal-9' })])), /fund vault's escrow .* for b-rehearsal-9/);
  const other = (await generateKeyPairSigner()).address;
  const w = world(); w.s.vault = other;
  await assert.rejects(amount(w), /not the fund vault's escrow|no escrow that is the fund vault's/);
  const m = world(); m.s.mint = other;
  await assert.rejects(amount(m), /mint/);
});

// Bug caught: a real bounty's escrow payout burned under an unrelated id (or a self-test under a real one).
test('escrow burn: a real bounty burns under its own id; only self-tests may map to another self-test id', async () => {
  await assert.rejects(amount(world([entry({ bounty: 'b-030', escrowBounty: 'b-rehearsal' })]), 'fund-burn', 'b-030'), /burn id/);
});


// Bug caught: one release backing two burns.
test('escrow burn: the same release in two payout entries is refused', async () => {
  await assert.rejects(amount(world([entry(), entry({ bounty: 'b-rehearsal-3' })])), /more than one payout entry/);
});

// Bug caught: an x402 paid record and an escrow entry for the same id would pick one silently.
test('escrow burn: an x402 paid record and an escrow entry for the same id are refused', async () => {
  const w = world();
  writeFileSync(w.s.state, JSON.stringify({ paid: { 'b-rehearsal-2': { amount: '1000000', sig: 'x', proofSha256: 'a'.repeat(64) } } }));
  await assert.rejects(amount(w), /both/);
});

// Bug caught: the signing page listed only open bounties and self-test records, so an escrow payout's burn id was missing.
test('escrow burn: the signing page lists each escrow payout burn id once', () => {
  const { s } = world([entry(), entry({ sig: '5'.repeat(88), bounty: 'b-031', escrowBounty: 'b-031' })]);
  assert.deepEqual(mainnet.escrowBurnIds(s), ['b-rehearsal-2', 'b-031']);
  assert.deepEqual(mainnet.escrowBurnIds({ spends: null }), []);
});

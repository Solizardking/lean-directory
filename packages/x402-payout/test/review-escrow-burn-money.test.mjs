// Money review of the escrow-payout burn (paidAmount -> escrowReleaseAmount, src/mainnet.mjs), 13 Dec 2026.
// Each test reproduces one finding and fails until it is fixed. The fixture is the real mainnet release 4g3BYBzr...
// (checked against getTransaction: same logs, same token balances; escrow C8zpAU3b... re-derives from the fund vault).
//   node --test --test-reporter=tap --test-concurrency=1 test/review-escrow-burn-money.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSigner, getProgramDerivedAddress, getAddressEncoder } from '@solana/kit';
import * as mainnet from '../src/mainnet.mjs';
import { LDR_MINT, VAULT } from '../src/facilitator.mjs';

const REL = JSON.parse(readFileSync(new URL('./fixtures/escrow-release-mainnet.json', import.meta.url), 'utf8'));
const ESCROW = 'VgcGtHzPR83hQ9Fq1BL3zDtq9M5SXoMEhhtBgnuTbRA';
const PAID = 1_000_000n;
const PAYEE_ATA = '8YfCBBz1QENARh2zGpJw3SjJ6jNppqBhFMcU9DMm5TVf';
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

function world(entries = [entry()], tx = relTx(), extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'escrow-burn-review-'));
  const spends = join(dir, 'fund-spends.json');
  writeFileSync(spends, JSON.stringify({ entries }));
  const s = { vault: VAULT, mint: LDR_MINT, bounties: [], spends, state: join(dir, 'agent-state.json'), rehearsals: {} };
  const chain = { async txStatus(sig) { return sig === REL.sig ? tx : { found: false }; }, getAccount: pinnedAccount, ...extra };
  return { s, chain };
}
const amount = ({ s, chain }, step = 'fund-burn', bounty = 'b-rehearsal-2') => mainnet.stepAmount(chain, s, step, bounty);

const DATA = REL.logs.find((l) => l.startsWith('Program data: '));
const fields = () => DATA.slice('Program data: '.length).split(' ').map((b) => Buffer.from(b, 'base64'));
const dataLine = (f) => `Program data: ${f.map((b) => b.toString('base64')).join(' ')}`;
const escrowFrame = REL.logs.slice(REL.logs.indexOf(`Program ${ESCROW} invoke [1]`)); // the release instruction, top level
const deeper = (lines) => lines.map((l) => l.replace(/ invoke \[(\d+)\]$/, (_, d) => ` invoke [${Number(d) + 1}]`));
const pad32 = (s) => { const b = Buffer.alloc(32); b.write(s); return b; };

// F1 (denial): a keeper that releases two bounties' escrows in one transaction makes both payouts unburnable for ever:
// the release count is taken over the whole transaction, not over this escrow's events.
test('F1 a release batched with another escrow\'s release in one transaction still backs its burn', async () => {
  const other = (await generateKeyPairSigner()).address;
  const [otherEscrow] = await getProgramDerivedAddress({ programAddress: ESCROW, seeds: [Buffer.from('escrow'), getAddressEncoder().encode(VAULT), pad32('b-031')] });
  const f = fields();
  f[1] = Buffer.from(getAddressEncoder().encode(otherEscrow));
  f[2] = pad32('b-031');
  f[4] = Buffer.from(getAddressEncoder().encode(other));
  f[8] = Buffer.alloc(8); f[8].writeBigUInt64LE(2_000_000n);
  const second = escrowFrame.map((l) => (l === DATA ? dataLine(f) : l));
  const tx = relTx({ logs: [...REL.logs, ...second], tokenBalances: [...relTx().tokenBalances, { address: other, mint: LDR_MINT, owner: null, pre: 0n, post: 2_000_000n }] });
  assert.equal(await amount(world([entry()], tx)), PAID);
});

// F2 (denial): release is permissionless and has no top-level check, so it can arrive by CPI (a solver's smart wallet,
// or anyone who read the salt from a failed first attempt). The event is still the escrow's own (the runtime attributes
// "Program data:" to the running program), but the parser only reads depth 1, so the payout can never be burned.
test('F2 a genuine release made by CPI still backs its burn', async () => {
  const W = (await generateKeyPairSigner()).address;
  const head = REL.logs.slice(0, REL.logs.indexOf(`Program ${ESCROW} invoke [1]`));
  const logs = [...head, `Program ${W} invoke [1]`, ...deeper(escrowFrame), `Program ${W} consumed 280000 of 400000 compute units`, `Program ${W} success`];
  assert.equal(await amount(world([entry()], relTx({ logs }))), PAID);
});

// F3 (denial): any other movement of the payee's token account in the same transaction (1 raw unit of dust sent in by
// whoever submits the release, or the solver selling the reward in the same transaction) fails the exact-delta check,
// and that transaction can never be burned for.
test('F3 other $LDR moving through the payee account in the release transaction does not block the burn', async () => {
  const bump = (post) => relTx({ tokenBalances: relTx().tokenBalances.map((x) => (x.address === PAYEE_ATA ? { ...x, post } : x)) });
  assert.equal(await amount(world([entry()], bump(PAID + 1n))), PAID, 'dust sent to the payee in the same transaction');
  assert.equal(await amount(world([entry()], bump(0n))), PAID, 'the solver sold the reward in the same transaction');
});

// F4 (hardening; spoofed events): the escrow program is still upgradeable (mainnet ProgramData EcaRdytc..., authority
// G7duBZjk..., deploy slot 480861109, bytes sha256 253414d7...03c616 as pinned). The burn trusts any top-level
// ldr_release_v1 from whatever code ran at release time and never checks the program is still the pinned deploy, so
// an upgraded program can mint "payouts" the fund then buys and burns for.
test('F4 a release by a redeployed escrow program (deploy slot moved past the pinned one) is refused', async () => {
  const progData = (await generateKeyPairSigner()).address;
  const programAcc = new Uint8Array(36); new DataView(programAcc.buffer).setUint32(0, 2, true); programAcc.set(getAddressEncoder().encode(progData), 4);
  const pd = new Uint8Array(45 + 8); const v = new DataView(pd.buffer);
  v.setUint32(0, 3, true); v.setBigUint64(4, 480_999_999n, true); pd[12] = 1; pd.set(getAddressEncoder().encode(progData), 13); // redeployed later
  const getAccount = async (a) => (a === ESCROW ? { owner: 'BPFLoaderUpgradeab1e11111111111111111111111', data: programAcc } : a === progData ? { owner: 'BPFLoaderUpgradeab1e11111111111111111111111', data: pd } : null);
  await assert.rejects(amount(world([entry()], relTx(), { getAccount })), /deploy|upgrad/);
});

// F5 (burn without a new payout): the self-test mapping is not bound to anything on chain. One release backs a burn under
// any id matching /^b-rehearsal(-\d+)?$/ (wider than isSelfTest: -0, -1, -02, -100 pass), so after b-rehearsal-2 is burned,
// relabelling the one ledger entry (no duplicate sig, so the only guard passes) makes the same release back another burn.
// The x402 path (memo + reward account) and a real bounty's escrow (escrowBounty === burn id) are bound by chain data.
test('F5 the b-rehearsal release backs exactly one burn id, b-rehearsal-2', async () => {
  for (const id of ['b-rehearsal-3', 'b-rehearsal-02', 'b-rehearsal-100', 'b-rehearsal-1']) {
    await assert.rejects(amount(world([entry({ bounty: id })]), 'fund-burn', id), /burn id/, `release 4g3BYBzr... burned again under ${id}`);
  }
});

// F6 (silent under-burn): two different releases recorded under one burn id: find() takes the first and the second payout
// is never burned and never reported.
test('F6 two releases recorded under the same burn id are refused, not silently shadowed', async () => {
  const shadow = entry({ sig: '5'.repeat(88), escrowBounty: 'b-rehearsal-3' });
  await assert.rejects(amount(world([entry(), shadow])), /more than one|two|both/);
});

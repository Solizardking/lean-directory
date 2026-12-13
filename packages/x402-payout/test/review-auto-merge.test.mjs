// Money review of merge 5ffa9ea (auto pay-and-burn + prove-upgrades audit fixes), 12 Dec 2026:
// private review notes (AUTO-MERGE-REVIEW.md). Fake chain and hand-built ledger rows: runs anywhere.
//   node --test --test-concurrency=1 packages/x402-payout/test/review-auto-merge.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSigner } from '@solana/kit';
import { getTokenEncoder, TOKEN_2022_PROGRAM_ADDRESS } from '@solana-program/token-2022';
import { VAULT, stepInstructions } from '../src/mainnet.mjs';
import { ataFor } from '../src/fund.mjs';
import { LDR_MINT } from '../src/facilitator.mjs';
import { classify, unexplained, FUND, seededAddress, bountyAccounts } from '../../../scripts/fund-ledger.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/ldr-mint.json', import.meta.url), 'utf8'));
const none = { __option: 'None' };
const R = 1_000_000n;
const SWAP_LOG = 'Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 invoke [1]';

function fakeChain() {
  const accounts = new Map([[LDR_MINT, { owner: TOKEN_2022_PROGRAM_ADDRESS, data: Uint8Array.from(Buffer.from(fixture.data, 'base64')) }]]);
  const txs = new Map();
  const token = (addr, amount) => accounts.set(addr, {
    owner: TOKEN_2022_PROGRAM_ADDRESS,
    data: getTokenEncoder().encode({ mint: LDR_MINT, owner: VAULT, amount, delegate: none, state: 1, isNative: none, delegatedAmount: 0n, closeAuthority: none, extensions: none }),
  });
  return {
    token, txs,
    async getAccount(a) { return accounts.get(a) ?? null; },
    async getBalance() { return 0n; },
    async rentExempt() { return 754_475n; },
    async blockhash() { return { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 10n }; },
    async txStatus(sig) { return txs.get(sig) ?? { found: false }; },
  };
}
const fill = async (chain, sig, n) => chain.txs.set(sig, { found: true, err: null, logs: [SWAP_LOG], fee: 5000n, balances: [{ address: VAULT, pre: 2_000_000_000n, post: 1_000_000_000n }], tokenBalances: [{ address: await ataFor(VAULT, LDR_MINT), mint: LDR_MINT, pre: 0n, post: n }] });
const ledger = (entries) => { const f = join(mkdtempSync(join(tmpdir(), 'merge-')), 'fund-spends.json'); writeFileSync(f, JSON.stringify({ entries })); return f; };
const entries = (f) => JSON.parse(readFileSync(f, 'utf8')).entries;

async function world() {
  const chain = fakeChain();
  chain.token(await ataFor(VAULT, LDR_MINT), 10n * R);
  for (const [sig, n] of [['burnfill', 2n * R], ['legacy', 2n * R], ['openfill', 2n * R], ['openfill2', 2n * R]]) await fill(chain, sig, n);
  return { chain, payout: (await generateKeyPairSigner()).address };
}

// (1) The merge's resolution: tx open's fills are purpose "open", the old rule 5's matched fills purpose "burn".
test('merge (1) reverse: a fill fund-burn reserved (purpose burn) never backs tx open, by --bought or by the ledger', async () => {
  const { chain, payout } = await world();
  const spends = ledger([{ sig: 'burnfill', date: '2026-12-12', kind: 'buy', bounty: 'b-001', purpose: 'burn', tokens: String(2n * R), what: 'matched', receipt: null }]);
  const open = (bought) => stepInstructions(chain, { step: 'open', bounty: 'b-001', payout, amount: R, bought, spends });
  await assert.rejects(open([]), /the matching buy comes first/, 'a purpose burn fill is not counted for open');
  await assert.rejects(open(['burnfill']), /already used/, 'and is refused when named');
  assert.equal(entries(spends).length, 1, 'nothing was reserved');
});

test('merge (1) forward: a fill tx open reserved (purpose open) never backs fund-burn or burn', async () => {
  const { chain, payout } = await world();
  const spends = ledger([]);
  const built = await stepInstructions(chain, { step: 'open', bounty: 'b-001', payout, amount: R, bought: ['openfill'], spends });
  assert.equal(built.done, false);
  assert.deepEqual(entries(spends).map((e) => [e.sig, e.bounty, e.purpose]), [['openfill', 'b-001', 'open']]);
  // a re-run (the transaction expired unsigned) reuses its own reserved fill and records nothing new
  await stepInstructions(chain, { step: 'open', bounty: 'b-001', payout, amount: R, bought: [], spends });
  assert.equal(entries(spends).length, 1);
  // old rule 5 steps for the same bounty: the open fill is neither counted nor accepted
  await assert.rejects(stepInstructions(chain, { step: 'fund-burn', bounty: 'b-001', payout, amount: R, bought: [], spends }), /the matching buy comes first/);
  await assert.rejects(stepInstructions(chain, { step: 'fund-burn', bounty: 'b-001', payout, amount: R, bought: ['openfill'], spends }), /already used/);
  chain.token(seededAddress(VAULT, 'lean-burn:b-001'), R); // an old-shape burn account holding the payout
  await assert.rejects(stepInstructions(chain, { step: 'burn', bounty: 'b-001', payout, amount: R, bought: [], spends }), /the matching buy comes first/);
  // nor another bounty's open
  await assert.rejects(stepInstructions(chain, { step: 'open', bounty: 'b-002', payout, amount: R, bought: ['openfill'], spends }), /already used/);
  assert.equal(entries(spends).length, 1);
});

test('merge (1): a reward buy recorded before the merge (kind buy, the bounty, no purpose) never backs tx open', async () => {
  const { chain, payout } = await world();
  const spends = ledger([{ sig: 'legacy', date: '2026-12-12', kind: 'buy', bounty: 'b-001', tokens: String(2n * R), what: 'Reward buy for b-001.', receipt: null }]);
  await assert.rejects(stepInstructions(chain, { step: 'open', bounty: 'b-001', payout, amount: R, bought: [], spends }), /the matching buy comes first/);
  await assert.rejects(stepInstructions(chain, { step: 'open', bounty: 'b-001', payout, amount: R, bought: ['legacy'], spends }), /already used/);
});

// (2) Ledger. Finding M1: the row takes its first leg's kind, and reward accounts come before burn accounts, so an
// `in-ldr` leg (1 raw $LDR sent into a reward account by someone other than the fund wallet) in front hides an
// outgoing leg from `unexplained`. The payout key is the delegate on every reward account and every burn reserve.
const f = { ...FUND, accounts: bountyAccounts(['b-001', 'b-002']) };
const RW1 = seededAddress(FUND.wallet, 'lean-bounty:b-001'), BR1 = seededAddress(FUND.wallet, 'lean-burn:b-001'), RW2 = seededAddress(FUND.wallet, 'lean-bounty:b-002');
const RENT = 2_074_080;
const bal = (i, amount, owner = FUND.wallet) => ({ accountIndex: i, owner, mint: FUND.mint, uiTokenAmount: { amount } });
const T = (keys, pre, post, preTokenBalances, postTokenBalances) => ({
  blockTime: 1796810000,
  transaction: { signatures: ['sig'], message: { accountKeys: keys.map((pubkey) => ({ pubkey })), instructions: [] } },
  meta: { preBalances: pre, postBalances: post, logMessages: [], err: null, preTokenBalances, postTokenBalances },
});
const SPONSOR = 'Sponsor11111', PAYOUT_KEY = 'PayoutKey111', THIEF = 'ThiefAta1111', DUST = 'DustAta11111';

test('merge (2) M1: the payout key draining a burn reserve is reported even with a 1 raw $LDR leg into the reward account', () => {
  // keys: sponsor, payout key, reward b-001 (+1 from the thief's dust account), burn reserve b-001 (-500 to the thief)
  const tx = T([SPONSOR, PAYOUT_KEY, RW1, BR1, THIEF, DUST], [5e7, 0, RENT, RENT, RENT, RENT], [5e7 - 5000, 0, RENT, RENT, RENT, RENT],
    [bal(2, '500'), bal(3, '500'), bal(4, '0', 'Thief'), bal(5, '9', 'Thief')], [bal(2, '501'), bal(3, '0'), bal(4, '500', 'Thief'), bal(5, '8', 'Thief')]);
  const row = classify(tx, f);
  assert.ok(row.legs.some((l) => l.kind === 'out' && l.bounty === 'b-001'), 'the reserve leg is classified as money out');
  // without the dust leg the same drain is reported (control)
  const plain = T([SPONSOR, PAYOUT_KEY, BR1, THIEF], [5e7, 0, RENT, RENT], [5e7 - 5000, 0, RENT, RENT], [bal(2, '500'), bal(3, '0', 'Thief')], [bal(2, '0'), bal(3, '500', 'Thief')]);
  assert.equal(unexplained([classify(plain, f)], []).length, 1);
  assert.equal(unexplained([row], []).length, 1, `a drain with a dust leg in front must still need a written entry (row kind ${row.kind})`);
});

test('merge (2) M1: the payout key moving a later bounty\'s reward out is reported even with a dust leg into an earlier one', () => {
  const tx = T([SPONSOR, PAYOUT_KEY, RW1, RW2, THIEF, DUST], [5e7, 0, RENT, RENT, RENT, RENT], [5e7 - 5000, 0, RENT, RENT, RENT, RENT],
    [bal(2, '500'), bal(3, '500'), bal(4, '0', 'Thief'), bal(5, '9', 'Thief')], [bal(2, '501'), bal(3, '0'), bal(4, '500', 'Thief'), bal(5, '8', 'Thief')]);
  const row = classify(tx, f);
  assert.ok(row.legs.some((l) => l.kind === 'payout' && l.bounty === 'b-002'));
  assert.equal(unexplained([row], []).length, 1, `b-002's reward leaving with no entry must be reported (row kind ${row.kind})`);
});

test('merge (2): a 12 Dec open is one bounty_account row with a burn_reserve leg; one entry for the bounty explains it', () => {
  const VAULT_ATA = 'VaultAta1111';
  const BR2 = seededAddress(FUND.wallet, 'lean-burn:b-002');
  const open = classify(T([FUND.wallet, VAULT_ATA, RW2, BR2], [1e9, 2e6, 0, 0], [1e9 - 2 * RENT - 5000, 2e6, RENT, RENT], [bal(1, '1000')], [bal(1, '0'), bal(2, '500'), bal(3, '500')]), f);
  assert.deepEqual([open.kind, open.lamports], ['bounty_account', 2 * RENT + 5000]);
  assert.deepEqual(open.legs.map((l) => l.kind), ['bounty_account', 'burn_reserve']);
  assert.equal(unexplained([open], []).length, 1);
  assert.equal(unexplained([open], [{ sig: 'sig', bounty: 'b-002' }]).length, 0);
});

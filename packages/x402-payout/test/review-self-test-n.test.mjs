// Money review of the numbered self-tests (b-rehearsal-2 .. -99), 12 Dec 2026 (the review report is private).
// Each test fails on ca0737f and states what the fund policy asks for. No chain, so it runs on Windows.
//   node --test --test-concurrency=1 packages/x402-payout/test/review-self-test-n.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSigner } from '@solana/kit';
import { keygen, loadCheckerKey, signRecord } from '../../../scripts/sign-verdict.mjs';
import { pickWinner } from '../../../scripts/check-bounty.mjs';
import { MAINNET, signVerdict } from '../src/order.mjs';
import { LDR_MINT } from '../src/facilitator.mjs';
import { ataFor } from '../src/fund.mjs';
import * as mainnet from '../src/mainnet.mjs';

// b-rehearsal's payTo, which /fund says is a wallet the fund controls, and the fund wallet itself.
const FUND_SELF_TEST_WALLET = '7MkmneqwSrgyX1a4gVPHpg17hMZMmRniuj8sC2CbzUcy';
const v = (bounty, over = {}) => ({
  accountCreatedAt: '2000-01-01T00:00:00Z', amount: '1000000', bounty, checkedAt: '2026-12-12T12:00:00Z', commit: 'c'.repeat(40), decimals: 6,
  login: 'rehearsal', mint: LDR_MINT, network: MAINNET, payTo: FUND_SELF_TEST_WALLET, pr: 0, proofSha256: 'a'.repeat(64),
  proofUrl: 'https://p.test/LICENSE', pushedAt: '2026-12-12T12:00:00Z', userId: 0, ...over,
});
const okPayTo = async () => ({ ok: true });
const noBounties = { bounties: [] };

async function withKey(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'review-self-test-n-'));
  try {
    await keygen(join(dir, 'k'));
    return await fn({ key: await loadCheckerKey(join(dir, 'k')), dir });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// F1. Fund policy (12 Dec 2026): a self-test pays at most 1 $LDR "to a wallet the fund controls". A real bounty's payTo
// comes from GitHub and --reviewed names the pull request; a self-test's payTo is a free field of an unsigned record file
// and --reviewed is the constant "rehearsal". Nothing compares it with a wallet the fund controls.
test('F1a: sign-verdict refuses a b-rehearsal-2 record whose payTo is not a fund-controlled wallet', () => withKey(async ({ key }) => {
  const outsider = (await generateKeyPairSigner()).address;
  const out = await signRecord({ record: { rehearsal: true, verdict: v('b-rehearsal-2', { payTo: outsider }) }, bounties: noBounties, key, reviewed: 'rehearsal', payToCheck: okPayTo }).catch((e) => e);
  assert.ok(out instanceof Error, `signed b-rehearsal-2 paying ${outsider}, a wallet the fund does not control, with the documented --reviewed rehearsal`);
}));

test('F1b: preflight (which gates auto) fails pay_to for a signed b-rehearsal-2 verdict paying a wallet the fund does not control', () => withKey(async ({ key }) => {
  const outsider = (await generateKeyPairSigner()).address;
  const fields = v('b-rehearsal-2', { payTo: outsider });
  const signed = await signVerdict(fields, key.privateKey);
  const off = () => { throw new Error('offline'); };
  const chain = { getAccount: async () => null, getBalance: off, rentExempt: off, txStatus: off };
  const s = { vault: mainnet.VAULT, mint: LDR_MINT, network: MAINNET, checkerPubkey: key.publicKey, bounties: [], caps: { perBounty: '1000000', perMonth: '10000000' }, rehearsals: { 'b-rehearsal-2': { rehearsal: true, verdict: fields } }, localVerdicts: null };
  const pf = await mainnet.preflight({ chain, fetchImpl: off, s, bounty: 'b-rehearsal-2', verdicts: [signed], github: () => [] });
  const payTo = pf.checks.find((c) => c.name === 'pay_to');
  assert.equal(pf.checks.find((c) => c.name === 'verdict').ok, true, 'the signed verdict is the policy winner');
  assert.equal(payTo.ok, false, `pay_to passed: ${payTo.detail}`);
}));

// F2. "already signed" is keyed on (bounty, pr), and the rehearsal branch accepts any pr, userId and login, so one
// self-test id can carry several signed verdicts. Rule 3 then pays the earliest pushedAt, a free field of the record.
test('F2: a self-test id is signed once; a second b-rehearsal-2 record with pr 1 and an earlier push is refused', () => withKey(async ({ key }) => {
  const first = await signRecord({ record: { rehearsal: true, verdict: v('b-rehearsal-2') }, bounties: noBounties, key, reviewed: 'rehearsal', payToCheck: okPayTo });
  // payTo is the fund wallet, so a fix for F1 alone does not make this pass.
  const second = await signRecord({
    record: { rehearsal: true, verdict: v('b-rehearsal-2', { pr: 1, userId: 1, login: 'someone', payTo: mainnet.VAULT, pushedAt: '2026-12-12T11:00:00Z' }) },
    bounties: noBounties, key, reviewed: 'rehearsal', existing: [first], payToCheck: okPayTo,
  }).catch((e) => e);
  if (second instanceof Error) return;
  const { winner } = pickWinner({ submissions: [first, second].map((x) => ({ ...x, ok: true, verdict: x })), now: Date.parse('2026-12-13T00:00:00Z') });
  assert.fail(`b-rehearsal-2 signed twice (pr 0 and pr ${second.pr}); rule 3 now pays ${winner.verdict.payTo === second.payTo ? 'the second record' : 'the first record'} (${winner.verdict.payTo})`);
}));

// F3. /fund prints each spends entry's `what` in its Spends table. tx open writes the entries for a self-test's fills itself
// (the runbook says not to add them by hand), and its text calls the self-test a bounty, where b-rehearsal's hand-written
// entries all say "rehearsal (operational self-test)" (fund policy: self-tests are labelled on /fund).
test('F3: the spends entry tx open writes for b-rehearsal-2\'s fill says it is a self-test, not a bounty', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'review-self-test-n-'));
  try {
    const spends = join(dir, 'fund-spends.json');
    writeFileSync(spends, JSON.stringify({ entries: [] }));
    const vaultAta = await ataFor(mainnet.VAULT, LDR_MINT);
    const chain = { txStatus: async () => ({
      found: true, err: null, fee: 5000n, balances: [{ address: mainnet.VAULT, pre: 1_000_000_000n, post: 990_000_000n }],
      tokenBalances: [{ address: vaultAta, mint: LDR_MINT, owner: mainnet.VAULT, pre: 0n, post: 2_000_000n }], logs: [`Program ${mainnet.SWAP_PROGRAMS[0]} invoke [1]`],
    }) };
    await mainnet.matchedBuy(chain, { bounty: 'b-rehearsal-2', amount: 2_000_000n, bought: ['5'.repeat(88)], spends, step: 'open' });
    const [e] = JSON.parse(readFileSync(spends, 'utf8')).entries;
    assert.equal(e.bounty, 'b-rehearsal-2');
    assert.match(e.what, /self-test/, `/fund Spends shows: ${e.what}`);
    assert.doesNotMatch(e.what, /the bounty opened/, `/fund Spends shows: ${e.what}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// F4. loadSettings now parses 98 more files; one that is not JSON throws out of every command that loads settings: plan,
// tx, preflight, pay, reconcile, reserve-burn, auto (before autoCli opens auto.log) and the signing page. Real bounties'
// pending reconciles and confirmed-payout burns wait until someone finds the file.
test('F4: one malformed numbered record does not stop loadSettings (and with it every payout, reconcile and burn)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'review-self-test-n-'));
  try {
    for (const d of [['apps', 'workbench'], ['registry'], ['ops', 'x402']]) mkdirSync(join(dir, ...d), { recursive: true });
    writeFileSync(join(dir, 'apps', 'workbench', 'wrangler.jsonc'), '{ "vars": {} }');
    writeFileSync(join(dir, 'registry', 'bounties.json'), JSON.stringify({ bounties: [{ id: 'b-001', status: 'open', reward_ldr: 1500 }] }));
    writeFileSync(join(dir, 'ops', 'x402', 'rehearsal-record-2.json'), JSON.stringify({ rehearsal: true, verdict: v('b-rehearsal-2') }));
    writeFileSync(join(dir, 'ops', 'x402', 'rehearsal-record-5.json'), '{ "rehearsal": true, "verdict": { "amount": "1000000",'); // a cut-off write or a bad hand edit
    let s;
    assert.doesNotThrow(() => { s = mainnet.loadSettings({ root: dir }); }, 'a broken rehearsal-record-5.json stops b-001 and b-rehearsal-2 too');
    assert.deepEqual(Object.keys(s.rehearsals), ['b-rehearsal-2']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

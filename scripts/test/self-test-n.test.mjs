// Numbered operational self-tests (b-rehearsal-2 .. -99): the checker signs them like b-rehearsal, under the same cap,
// and the fund ledger reads their accounts once the public ledger names them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keygen, loadCheckerKey, signRecord, main, REHEARSAL_MAX } from '../sign-verdict.mjs';
import { ledgerIds } from '../fund-ledger.mjs';
import { MAINNET } from '../../packages/x402-payout/src/order.mjs';
import { LDR_MINT } from '../check-bounty.mjs';

const PAY_TO = '7MkmneqwSrgyX1a4gVPHpg17hMZMmRniuj8sC2CbzUcy';
const v = (bounty, over = {}) => ({ accountCreatedAt: '2000-01-01T00:00:00Z', amount: '1000000', bounty, checkedAt: '2026-12-12T00:00:00Z', commit: 'c'.repeat(40), decimals: 6, login: 'rehearsal', mint: LDR_MINT, network: MAINNET, payTo: PAY_TO, pr: 0, proofSha256: 'a'.repeat(64), proofUrl: 'https://p.test/x', pushedAt: '2026-12-12T00:00:00Z', userId: 0, ...over });

test('sign-verdict: b-rehearsal-2 signs from a rehearsal record with --reviewed rehearsal, at most 1 $LDR, once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'self-test-n-'));
  try {
    await keygen(join(dir, 'k'));
    const key = await loadCheckerKey(join(dir, 'k'));
    const sign = (over) => signRecord({ record: { rehearsal: true, verdict: v('b-rehearsal-2') }, bounties: { bounties: [] }, key, reviewed: 'rehearsal', payToCheck: async () => ({ ok: true }), ...over });
    const signed = await sign();
    assert.equal(signed.bounty, 'b-rehearsal-2');
    await assert.rejects(sign({ reviewed: '0' }), /--reviewed rehearsal/);
    await assert.rejects(sign({ record: { verdict: v('b-rehearsal-2') } }), /rehearsal record/);
    // Fund policy: a self-test pays at most 1 $LDR; only the finished b-rehearsal keeps its 1,000 $LDR limit.
    await assert.rejects(sign({ record: { rehearsal: true, verdict: v('b-rehearsal-2', { amount: '1000001' }) } }), /over 1000000 raw units \(1 \$LDR\)/);
    assert.equal((await sign({ record: { rehearsal: true, verdict: v('b-rehearsal', { amount: String(REHEARSAL_MAX) }) } })).amount, String(REHEARSAL_MAX));
    await assert.rejects(sign({ record: { rehearsal: true, verdict: v('b-rehearsal-1') } }), /self-test verdict/);
    await assert.rejects(sign({ existing: [signed] }), /already signed/);
    assert.equal((await sign({ existing: [{ ...signed, bounty: 'b-rehearsal' }] })).bounty, 'b-rehearsal-2', 'b-rehearsal\'s verdict does not block it');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Bug caught: the ledger never reading b-rehearsal-2's reward and burn accounts, so its open, payout and burn rows
// would carry no bounty and /fund could not label them as a self-test.
test('fund-ledger: b-rehearsal always, plus every self-test id the public ledger names; never another id', () => {
  const bounties = [{ id: 'b-001', status: 'open' }, { id: 'b-002', status: 'upcoming' }];
  assert.deepEqual(ledgerIds(bounties, []), ['b-001', 'b-rehearsal']);
  const entries = [{ kind: 'buy', bounty: 'b-rehearsal-2', purpose: 'open' }, { kind: 'buy', bounty: 'b-rehearsal-2' }, { kind: 'buy', bounty: 'b-rehearsal-100' }, { kind: 'buy', bounty: 'b-xyz' }, { kind: 'out' }];
  assert.deepEqual(ledgerIds(bounties, entries), ['b-001', 'b-rehearsal', 'b-rehearsal-2']);
});

// Bug caught (money review, pre-existing): `sign-verdict rehearsal <file> --reviewed <n>` signing a real bounty's record
// from a hand-written file, with no GitHub read, rule 3 or cohort check.
test('sign-verdict rehearsal mode refuses a verdict that is not a self-test, whatever --reviewed says', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'self-test-n-'));
  try {
    await keygen(join(dir, 'k'));
    const file = join(dir, 'record.json');
    writeFileSync(file, JSON.stringify({ verdict: v('b-001', { pr: 7, userId: 4242, login: 'solver' }), bounty: 'b-001', pr: 7 }));
    for (const reviewed of ['7', 'rehearsal']) {
      await assert.rejects(main(['rehearsal', file, '--key', join(dir, 'k'), '--reviewed', reviewed, '--verdicts', join(dir, 'v.json'), '--no-rpc']), /not a self-test/, reviewed);
    }
    assert.equal(existsSync(join(dir, 'v.json')), false, 'nothing signed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

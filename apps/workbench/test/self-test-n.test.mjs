// /fund labels for numbered self-tests (b-rehearsal-2 .. -99): their rows read "Self-test <id>, not a bounty", exactly
// as b-rehearsal's do, and no bounty row is pulled in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { selfTestOf, ledgerKind } from '../src/fund-page.mjs';

test('/fund: rows tied to b-rehearsal-2 by the chain or by the spends ledger are labelled as its self-test', () => {
  const rows = [{ sig: 'a', kind: 'bounty_account', bounty: 'b-rehearsal-2' }, { sig: 'b', kind: 'buy' }, { sig: 'c', kind: 'payout', bounty: 'b-rehearsal' }, { sig: 'd', kind: 'payout', bounty: 'b-001' }, { sig: 'e', kind: 'buy' }];
  const entries = [{ sig: 'b', kind: 'buy', bounty: 'b-rehearsal-2', purpose: 'open' }, { sig: 'e', kind: 'buy', bounty: 'b-001', purpose: 'open' }];
  const of = selfTestOf(rows, entries);
  assert.deepEqual([...of.entries()].sort(), [['a', 'b-rehearsal-2'], ['b', 'b-rehearsal-2'], ['c', 'b-rehearsal']]);
  assert.equal(ledgerKind({ kind: 'bounty_account', selfTest: 'b-rehearsal-2' }), 'Self-test b-rehearsal-2, not a bounty: reward account opened and funded');
  assert.equal(ledgerKind({ kind: 'buy', selfTest: 'b-rehearsal-2' }), 'Self-test b-rehearsal-2, not a bounty: $LDR buy');
  assert.equal(ledgerKind({ kind: 'delegate_burn', selfTest: 'b-rehearsal-2' }), 'Self-test b-rehearsal-2, not a bounty: $LDR burned by the payout key');
  assert.equal(ledgerKind({ kind: 'payout', selfTest: 'b-rehearsal' }), 'Self-test b-rehearsal, not a bounty: payout (x402)');
});

// Numbered operational self-tests (b-rehearsal-2 .. b-rehearsal-99) beside the finished b-rehearsal: the id shape, the
// Worker route, the settings and record files, the reward, and the rehearsal command. No chain (runs on Windows too);
// the LiteSVM run of b-rehearsal-2 through open, auto pay and auto burn is in int-mainnet-e2e.test.mjs.
//   node --test --test-concurrency=1 test/self-test-n.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleX402Proof } from '../../../apps/workbench/src/x402-proofs.mjs';
import { MAINNET, isSelfTest, checkVerdictShape, signVerdict, sha256Hex, paymentRequiredFor, decodeHeader } from '../src/order.mjs';
import * as mainnet from '../src/mainnet.mjs';
import { LDR_MINT } from '../src/facilitator.mjs';
import { rewardAccountFor } from '../src/fund.mjs';
import { getTokenEncoder, TOKEN_2022_PROGRAM_ADDRESS } from '@solana-program/token-2022';

const ADDR = '7MkmneqwSrgyX1a4gVPHpg17hMZMmRniuj8sC2CbzUcy';
const FEE = 'Vote111111111111111111111111111111111111111';
const verdict = (bounty, over = {}) => ({
  amount: '1000000', bounty, checkedAt: '2026-12-12T00:00:00Z', commit: 'c9c1ec5cfde2fbe2616e056b944106e34d95c5a7', decimals: 6, mint: LDR_MINT,
  network: MAINNET, payTo: ADDR, proofSha256: 'a'.repeat(64), proofUrl: 'https://p.test/LICENSE', pushedAt: '2026-12-12T00:00:00Z',
  accountCreatedAt: '2000-01-01T00:00:00Z', login: 'rehearsal', pr: 0, userId: 0, ...over,
});

// Bug caught: a second self-test id refused everywhere (shape, Worker, signer), or a loose pattern letting a bounty-like id
// (b-rehearsal-1, -100, b-rehearsal2) through as a self-test with pr 0.
test('self-test ids: b-rehearsal and b-rehearsal-2..99 only; pr 0 and userId 0 only there', () => {
  for (const id of ['b-rehearsal', 'b-rehearsal-2', 'b-rehearsal-9', 'b-rehearsal-10', 'b-rehearsal-99']) {
    assert.equal(isSelfTest(id), true, id);
    assert.doesNotThrow(() => checkVerdictShape(verdict(id)), id);
  }
  for (const id of ['b-rehearsal-0', 'b-rehearsal-1', 'b-rehearsal-01', 'b-rehearsal-100', 'b-rehearsal2', 'b-rehearsal-', 'b-001', 'x-rehearsal-2', undefined]) assert.equal(isSelfTest(id), false, String(id));
  for (const id of ['b-rehearsal-1', 'b-rehearsal-100', 'b-rehearsal-02']) assert.throws(() => checkVerdictShape(verdict(id)), /bounty/, id);
  assert.throws(() => checkVerdictShape(verdict('b-001')), /pr/, 'a bounty verdict still needs a pull request');
});

test('402 description: b-rehearsal-2 is a self-test, not a bounty; b-rehearsal keeps its recorded text', () => {
  const d = (id) => paymentRequiredFor(verdict(id), FEE, 'https://x').resource.description;
  assert.match(d('b-rehearsal-2'), /^b-rehearsal-2, an operational self-test of the payout rail, not a bounty\. Its "proof" \(sha256 a{64}\) is a stand-in, not a Lean proof: https:\/\/p\.test\/LICENSE\.$/);
  assert.match(d('b-rehearsal'), /for the 12 Dec 2026 self-test, the repository's LICENSE file at commit c9c1ec5\.$/);
});

test('Worker route: /x402/proofs/b-rehearsal-2/<sha>/0 offers its signed order; b-rehearsal-100 is not a route', async () => {
  const k = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const pub = Buffer.from(await crypto.subtle.exportKey('raw', k.publicKey)).toString('base64');
  const proof = 'MIT License\n';
  const sha = await sha256Hex(new TextEncoder().encode(proof));
  const v = await signVerdict(verdict('b-rehearsal-2', { proofSha256: sha }), k.privateKey);
  const env = { X402_VERDICTS_URL: 'https://v.test/v.json', X402_CHECKER_PUBKEY: pub, X402_FACILITATOR_URL: 'https://f.test/', X402_FEE_PAYER: FEE, X402_NETWORK: MAINNET, X402_MAINNET: 'enabled' };
  const fetchImpl = async (u) => (u === env.X402_VERDICTS_URL ? Response.json({ verdicts: [v] }) : u === v.proofUrl ? new Response(proof) : new Response('', { status: 404 }));
  const get = (p) => handleX402Proof(new Request(`https://lean.directory${p}`), env, { fetchImpl });
  const r = await get(`/x402/proofs/b-rehearsal-2/${sha}/0`);
  assert.equal(r.status, 402);
  const offer = decodeHeader(r.headers.get('payment-required'));
  assert.equal(offer.accepts[0].extra.memo, `ldr:b-rehearsal-2:${sha}`);
  assert.match(offer.resource.description, /^b-rehearsal-2, an operational self-test/);
  assert.equal((await get(`/x402/proofs/b-rehearsal-100/${sha}/0`)).status, 404);
});

/** A repo root with the files loadSettings reads. */
function root({ records = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'self-test-n-'));
  for (const d of [['apps', 'workbench'], ['registry'], ['ops', 'x402']]) mkdirSync(join(dir, ...d), { recursive: true });
  writeFileSync(join(dir, 'apps', 'workbench', 'wrangler.jsonc'), '{ "vars": {} }');
  writeFileSync(join(dir, 'registry', 'bounties.json'), JSON.stringify({ bounties: [{ id: 'b-001', status: 'open', reward_ldr: null }] }));
  for (const [name, rec] of Object.entries(records)) writeFileSync(join(dir, 'ops', 'x402', name), JSON.stringify(rec));
  return dir;
}

// Bug caught: a second record overwriting the first (one fixed file name), or b-rehearsal-2 read from b-rehearsal's record.
test('settings: one record file per self-test id; rewardOf and selfTestIds read the right one', () => {
  assert.match(mainnet.recordFile('b-rehearsal'), /[\\/]ops[\\/]x402[\\/]rehearsal-record\.json$/);
  assert.match(mainnet.recordFile('b-rehearsal-2'), /[\\/]ops[\\/]x402[\\/]rehearsal-record-2\.json$/);
  assert.match(mainnet.recordFile('b-rehearsal-42'), /rehearsal-record-42\.json$/);
  assert.throws(() => mainnet.recordFile('b-rehearsal-1'), /b-rehearsal-2/);
  const dir = root({ records: {
    'rehearsal-record.json': { rehearsal: true, verdict: verdict('b-rehearsal', { amount: '1000000' }) },
    'rehearsal-record-2.json': { rehearsal: true, verdict: verdict('b-rehearsal-2', { amount: '1000000' }) },
    'rehearsal-record-3.json': { rehearsal: true, verdict: verdict('b-rehearsal-2', { amount: '5' }) }, // names another id: ignored
    'rehearsal-record-x.json': { rehearsal: true, verdict: verdict('b-rehearsal-2') },
  } });
  const s = mainnet.loadSettings({ root: dir });
  assert.equal(s.rehearsal.verdict.bounty, 'b-rehearsal', 'b-rehearsal keeps its own record');
  assert.deepEqual(Object.keys(s.rehearsals), ['b-rehearsal-2']);
  assert.deepEqual(mainnet.selfTestIds(s), ['b-rehearsal', 'b-rehearsal-2']);
  assert.equal(mainnet.rewardOf(s, 'b-rehearsal-2'), 1_000_000n);
  assert.throws(() => mainnet.rewardOf(s, 'b-rehearsal-3'), /no rehearsal record for b-rehearsal-3/);
  // Fund policy: a self-test pays at most 1 $LDR. b-rehearsal keeps its recorded 1,000 $LDR limit.
  assert.throws(() => mainnet.rewardOf({ ...s, rehearsals: { 'b-rehearsal-2': { verdict: { amount: '1000001' } } } }, 'b-rehearsal-2'), /is not 1 to 1000000 raw units/);
  assert.equal(mainnet.rewardOf({ rehearsal: { verdict: { amount: '1000000000' } } }, 'b-rehearsal'), 1_000_000_000n);
  assert.deepEqual(mainnet.selfTestIds(mainnet.loadSettings({ root: root() })), []);
});

// Bug caught: a hand-edited b-rehearsal-2 record over 1 $LDR reaching the payout (preflight gates pay and auto), or
// preflight hiding why the reward was refused.
test('preflight: a self-test over 1 $LDR fails its reward check with the cap; 1 $LDR passes it', async () => {
  const off = () => { throw new Error('offline'); };
  const chain = { getAccount: off, getBalance: off, rentExempt: off, txStatus: off };
  const reward = async (amount) => (await mainnet.preflight({ chain, fetchImpl: off, s: { vault: mainnet.VAULT, mint: LDR_MINT, bounties: [], caps: { perBounty: '1000000000' }, rehearsals: { 'b-rehearsal-2': { verdict: { amount } } } }, bounty: 'b-rehearsal-2', verdicts: [] })).checks.find((c) => c.name === 'reward');
  const over = await reward('1000001');
  assert.equal(over.ok, false);
  assert.match(over.detail, /the rehearsal amount 1000001 is not 1 to 1000000 raw units/);
  assert.deepEqual(await reward('1000000'), { name: 'reward', ok: true, detail: '1000000 raw units' });
});

test('open takes a self-test\'s reward from its own record', async () => {
  const s = { rehearsal: { verdict: { amount: '250000000' } }, rehearsals: { 'b-rehearsal-2': { verdict: { amount: '1000000' } } }, bounties: [] };
  assert.equal(await mainnet.stepAmount(null, s, 'open', 'b-rehearsal-2'), 1_000_000n);
  assert.equal(await mainnet.stepAmount(null, s, 'open', 'b-rehearsal'), 250_000_000n);
});

// Bug caught: `rehearsal --id b-rehearsal-2` writing b-rehearsal's record, or the finished b-rehearsal's frozen record
// blocking a new id; a bad id accepted.
test('rehearsal --id b-rehearsal-2: its own record, checked against its own reward account', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'self-test-n-'));
  const file = join(dir, 'rehearsal-record-2.json');
  const accounts = new Set();
  const none = { __option: 'None' };
  const data = getTokenEncoder().encode({ mint: LDR_MINT, owner: mainnet.VAULT, amount: 1_000_000n, delegate: none, state: 1, isNative: none, delegatedAmount: 0n, closeAuthority: none, extensions: none });
  const chain = { async getAccount(a) { return accounts.has(a) ? { owner: TOKEN_2022_PROGRAM_ADDRESS, data } : null; } };
  const fetchImpl = async () => new Response('MIT License\n');
  const frozenB1 = { rehearsal: true, verdict: verdict('b-rehearsal') };
  const s = { vault: mainnet.VAULT, mint: LDR_MINT, rehearsal: frozenB1, rehearsals: {}, localVerdicts: [{ ...frozenB1.verdict, sig: 'x' }] };
  const log = console.log; const lines = []; console.log = (m) => lines.push(m);
  try {
    await assert.rejects(mainnet.rehearsal(s, { id: 'b-rehearsal-1', 'pay-to': ADDR, amount: '1000000' }, { chain, fetchImpl, file }), /--id/);
    await assert.rejects(mainnet.rehearsal(s, { id: 'b-rehearsal-2', 'pay-to': ADDR, amount: '1000001' }, { chain, fetchImpl, file }), /1 to 1000000>/);
    await assert.rejects(mainnet.rehearsal(s, { id: 'b-rehearsal-2', 'pay-to': FEE, amount: '1000000' }, { chain, fetchImpl, file }), /fund-controlled/, 'a recipient the fund does not control');
    assert.equal(existsSync(file), false);
    await mainnet.rehearsal(s, { id: 'b-rehearsal-2', 'pay-to': ADDR, amount: '1000000' }, { chain, fetchImpl, file });
    assert.equal(existsSync(`${file}.tmp`), false, 'written through a temp file and renamed');
    const rec = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(rec.rehearsal, true);
    assert.deepEqual([rec.verdict.bounty, rec.verdict.amount, rec.verdict.payTo, rec.verdict.pr, rec.verdict.userId], ['b-rehearsal-2', '1000000', ADDR, 0, 0]);
    assert.match(lines.join('\n'), /b-rehearsal-2 pays 1000000 raw units/);
    assert.match(lines.join('\n'), /tx open b-rehearsal-2/);
    assert.ok(!/ops\/x402\/rehearsal-record\.json/.test(lines.join('\n')));
    s.rehearsals = { 'b-rehearsal-2': rec };
    await assert.rejects(mainnet.rehearsal(s, { id: 'b-rehearsal-2', 'pay-to': ADDR, amount: '500000' }, { chain, fetchImpl, file }), /--reset/);
    accounts.add(await rewardAccountFor(mainnet.VAULT, 'b-rehearsal-2'));
    await assert.rejects(mainnet.rehearsal(s, { id: 'b-rehearsal-2', 'pay-to': ADDR, amount: '500000', reset: true }, { chain, fetchImpl, file }), /frozen/);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).verdict.amount, '1000000');
  } finally { console.log = log; }
});

// Money review of beta-rules 49dd88f (BETA_PERIOD): the payer side. Each test fails on 49dd88f and names one finding in
// the beta-rules money review of 12 Dec 2026 (BR-n). Fake chain, fake GitHub, temp state; no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSigner } from '@solana/kit';
import { getTokenEncoder, TOKEN_2022_PROGRAM_ADDRESS } from '@solana-program/token-2022';
import { preflight, agentFor, VAULT } from '../src/mainnet.mjs';
import { rewardAccountFor } from '../src/fund.mjs';
import { LDR_MINT } from '../src/facilitator.mjs';
import { MAINNET, signVerdict, sha256Hex, paymentRequiredFor, encodeHeader, proofPath } from '../src/order.mjs';
import { BETA_PERIOD } from '../../../registry/bounties.mjs';
import { pickWinner } from '../../../scripts/check-bounty.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/ldr-mint.json', import.meta.url), 'utf8'));
const REWARD = 1_500_000_000n;
const none = { __option: 'None' };
const some = (value) => ({ __option: 'Some', value });
const COHORT = [4242];
const OUTSIDER = 9999;

function fakeChain() {
  const accounts = new Map([[LDR_MINT, { owner: TOKEN_2022_PROGRAM_ADDRESS, data: Uint8Array.from(Buffer.from(fixture.data, 'base64')) }]]);
  const balances = new Map();
  const token = (addr, { owner = VAULT, amount = 0n, delegate = null, delegatedAmount = 0n } = {}) => accounts.set(addr, {
    owner: TOKEN_2022_PROGRAM_ADDRESS,
    data: getTokenEncoder().encode({ mint: LDR_MINT, owner, amount, delegate: delegate ? some(delegate) : none, state: 1, isNative: none, delegatedAmount, closeAuthority: none, extensions: none }),
  });
  return { token, accounts, balances, async getAccount(a) { return accounts.get(a) ?? null; }, async getBalance(a) { return balances.get(a) ?? 0n; } };
}

/** A bounty ready to pay on a fake mainnet, with one signed verdict from `userId`. */
async function world(userId) {
  const chain = fakeChain();
  const [payout, sponsor, solver] = await Promise.all([1, 2, 3].map(() => generateKeyPairSigner()));
  const k = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const checkerPubkey = Buffer.from(await crypto.subtle.exportKey('raw', k.publicKey)).toString('base64');
  const proof = new TextEncoder().encode('theorem t : True := trivial\n');
  const v = await signVerdict({ bounty: 'b-001', proofSha256: await sha256Hex(proof), proofUrl: 'https://raw.test/Proof.lean', payTo: solver.address, mint: LDR_MINT, network: MAINNET, amount: String(REWARD), decimals: 6, commit: 'c'.repeat(40), checkedAt: '2026-12-12T00:00:00Z', pushedAt: '2026-12-12T00:00:00Z', accountCreatedAt: '2025-01-01T00:00:00Z', login: 'someone', pr: 7, userId }, k.privateKey);
  const dir = mkdtempSync(join(tmpdir(), 'beta-review-'));
  const s = {
    vault: VAULT, mint: LDR_MINT, network: MAINNET, origin: 'https://lean.directory', sponsor: sponsor.address, payout: payout.address, checkerPubkey,
    verdictsUrl: 'https://v.test/v.json', facilitatorUrl: 'https://lean.directory/x402/facilitator', caps: { perBounty: String(REWARD), perMonth: String(3n * REWARD) },
    mainnetEnabled: true, auto: true, state: join(dir, 'agent-state.json'), bounties: [{ id: 'b-001', status: 'open', reward_ldr: '1500' }], rehearsal: null,
  };
  chain.token(await rewardAccountFor(VAULT, 'b-001'), { amount: REWARD, delegate: payout.address, delegatedAmount: REWARD });
  chain.balances.set(sponsor.address, 50_000_000n);
  const offer = paymentRequiredFor(v, sponsor.address, `https://lean.directory${proofPath('b-001', v.proofSha256, v.pr)}`);
  const fetchImpl = async (u) => {
    if (u === s.verdictsUrl) return Response.json({ verdicts: [v] });
    if (u === `${s.facilitatorUrl}/supported`) return Response.json({ kinds: [{ x402Version: 2, scheme: 'exact', network: MAINNET, extra: { feePayer: sponsor.address } }] });
    if (u === v.proofUrl) return new Response(proof);
    if (u.startsWith('https://lean.directory/x402/proofs/')) return new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': encodeHeader(offer) } });
    return new Response('', { status: 404 });
  };
  // The read-only GitHub the CLI already holds (ghApi): no open pull requests; the cohort repository's collaborators.
  const github = (path) => (path.startsWith('repos/kaylum54/lean-beta-cohort/collaborators') ? COHORT.map((id) => ({ id })) : []);
  return { chain, s, v, fetchImpl, github, payout, sponsor, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('BR-1 preflight: while BETA_PERIOD is true a verdict for a GitHub account outside the cohort fails preflight', async () => {
  assert.equal(BETA_PERIOD, true);
  const w = await world(OUTSIDER);
  try {
    // Called as `preflight` and `auto` call it: nothing about the cohort is passed in, so membership must be read or refused.
    const r = await preflight({ chain: w.chain, fetchImpl: w.fetchImpl, s: w.s, bounty: 'b-001', github: w.github });
    const bad = r.checks.filter((c) => !c.ok);
    assert.ok(bad.some((c) => /cohort/.test(c.detail)), `preflight passed a non-cohort winner during the beta: failing checks ${JSON.stringify(bad)}`);
  } finally { w.done(); }
});

test('BR-1 agent: the mainnet agent (agentFor, as pay and auto build it) refuses a non-cohort verdict during the beta before touching the chain', async () => {
  const w = await world(OUTSIDER);
  try {
    w.chain.getAccount = async () => { throw new Error('REACHED THE CHAIN: about to pay'); };
    const agent = await agentFor({ cmd: 'pay', s: w.s, chain: w.chain, bounty: 'b-001', payout: w.payout, sponsor: w.sponsor, pf: { checks: [{ name: 'preflight', ok: true }] }, loadVerdicts: async () => [w.v], fetchImpl: w.fetchImpl });
    await assert.rejects(
      agent.pay({ url: `${w.s.origin}${proofPath('b-001', w.v.proofSha256, w.v.pr)}`, verdict: w.v, payoutTxt: w.v.payTo }),
      (e) => { assert.match(e.message, /cohort/, `the agent went on to pay a userId outside the cohort: ${e.message}`); return true; },
    );
  } finally { w.done(); }
});

test('BR-7 (rehearsal-2): numbered self-tests all carry userId 0, so the fourth self-test in 7 days is queued 72 hours as if one solver', () => {
  const now = Date.parse('2026-12-14T12:00:00Z');
  const priorWins = ['2026-12-12T04:00:00Z', '2026-12-13T09:00:00Z', '2026-12-14T09:00:00Z'].map((at, i) => ({ userId: 0, payTo: `fund-wallet-${i}`, at }));
  const selfTest = { pr: 0, userId: 0, login: 'rehearsal', payTo: 'fund-wallet-3', pushedAt: '2026-12-14T11:00:00Z', accountCreatedAt: '2000-01-01T00:00:00Z', ok: true };
  const r = pickWinner({ submissions: [selfTest], priorWins, now });
  assert.equal(r.winner?.pr, 0, `a self-test is not a solver, but rule 8 queued it: ${JSON.stringify(r.ranked[0].reason)} (pending ${r.pending})`);
});

// Money review of 97945d7 (auto payouts, burn reserve at open): reproductions on LiteSVM against the real Token-2022.
// Report: the private review notes (AUTO-MONEY-REVIEW.md). Reworked 12 Dec 2026 for the burn reserve of BURN-MARK-neon.md
// (ImmutableOwner, close authority locked to the incinerator at open, payout key only the delegate); kept as regression tests.
// LiteSVM has no Windows build: run in WSL or Linux.
//   node --test --test-concurrency=1 test/int-review-auto-money.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSigner, lamports, createNoopSigner } from '@solana/kit';
import {
  getTokenEncoder, getMintDecoder, getTransferCheckedInstruction, getSetAuthorityInstruction, getRevokeInstruction, AuthorityType, TOKEN_2022_PROGRAM_ADDRESS,
} from '@solana-program/token-2022';
import { litesvmChain, decodeWire, sendIxs } from '../src/chain.mjs';
import { readTokenAccount, rewardAccountFor, burnAccountFor, ataFor, ensureRecipientAta, BURNED_MARK } from '../src/fund.mjs';
import { LDR_MINT } from '../src/facilitator.mjs';
import { MAINNET, memoFor } from '../src/order.mjs';
import { VAULT, unsignedTx } from '../src/mainnet.mjs';
import { autoRun, burnReserve } from '../src/auto.mjs';
import { getCloseAccountInstruction, getBurnCheckedInstruction } from '@solana-program/token-2022';

let LiteSVM = null;
try { ({ LiteSVM } = createRequire(import.meta.url)('litesvm')); } catch {}
const opts = { skip: LiteSVM ? false : 'litesvm has no native binding here (Windows); run in WSL or Linux' };

const fixture = JSON.parse(readFileSync(new URL('fixtures/ldr-mint.json', import.meta.url), 'utf8'));
const R = 250_000_000n;
const BOUNTY = 'b-rehearsal';
const SHA = 'a'.repeat(64);
const MEMO = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
const none = { __option: 'None' };
const some = (value) => ({ __option: 'Some', value });
const T22 = { programAddress: TOKEN_2022_PROGRAM_ADDRESS };

/** A bounty opened under the amended rule 5: reward account and burn reserve armed for the payout key, as tx open leaves them. */
async function armed() {
  const dir = mkdtempSync(join(tmpdir(), 'x402-review-'));
  const svm = new LiteSVM().withSigverify(false); // the fund wallet's signature is a placeholder, as in int-mainnet-e2e
  const chain = litesvmChain(svm);
  const mintData = Uint8Array.from(Buffer.from(fixture.data, 'base64'));
  svm.setAccount({ address: LDR_MINT, executable: false, lamports: lamports(10_000_000n), programAddress: TOKEN_2022_PROGRAM_ADDRESS, space: BigInt(mintData.length), data: mintData });
  const [payout, sponsor, solver, thief] = await Promise.all([1, 2, 3, 4].map(() => generateKeyPairSigner()));
  for (const a of [VAULT, sponsor.address, thief.address]) svm.airdrop(a, lamports(5_000_000_000n));
  const token = (address, { amount, delegate = null, delegatedAmount = 0n, closeAuthority = null, immutable = false }) => svm.setAccount({
    address, executable: false, lamports: lamports(2_074_080n), programAddress: TOKEN_2022_PROGRAM_ADDRESS, space: immutable ? 170n : 165n,
    data: getTokenEncoder().encode({ mint: LDR_MINT, owner: VAULT, amount, delegate: delegate ? some(delegate) : none, state: 1, isNative: none, delegatedAmount, closeAuthority: closeAuthority ? some(closeAuthority) : none, extensions: immutable ? some([{ __kind: 'ImmutableOwner' }]) : none }),
  });
  const [ra, ba] = [await rewardAccountFor(VAULT, BOUNTY), await burnAccountFor(VAULT, BOUNTY)];
  token(ra, { amount: R, delegate: payout.address, delegatedAmount: R });
  token(ba, { amount: R, delegate: payout.address, delegatedAmount: R, closeAuthority: BURNED_MARK, immutable: true });
  const vaultSend = async (instructions) => {
    const tx = decodeWire(unsignedTx(VAULT, instructions, await chain.blockhash()).base64);
    return chain.send({ ...tx, signatures: { ...tx.signatures, [VAULT]: crypto.getRandomValues(new Uint8Array(64)) } });
  };
  const s = {
    vault: VAULT, mint: LDR_MINT, network: MAINNET, origin: 'https://lean.directory', sponsor: sponsor.address, payout: payout.address, checkerPubkey: 'unused',
    verdictsUrl: 'https://verdicts.test/v.json', facilitatorUrl: 'https://lean.directory/x402/facilitator', caps: { perBounty: String(R), perMonth: String(10n * R) },
    mainnetEnabled: true, auto: true, state: join(dir, 'agent-state.json'), bounties: [], rehearsal: null, localVerdicts: null, spends: join(dir, 'fund-spends.json'),
  };
  const supply = () => getMintDecoder().decode(svm.getAccount(LDR_MINT).data).supply;
  const has = async (owner) => (await readTokenAccount(chain, await ataFor(owner, LDR_MINT)))?.amount ?? 0n;
  const run = async () => { const lines = []; const r = await autoRun({ s, chain, payout, sponsor, fetchImpl: async () => Response.json({ verdicts: [] }), github: () => [], log: (l) => lines.push(l) }); return { ...r, lines }; };
  const burned = () => JSON.parse(readFileSync(s.state, 'utf8')).burned?.[BOUNTY];
  return { dir, svm, chain, payout, sponsor, solver, thief, ra, ba, vaultSend, s, supply, has, token, run, burned };
}

/** The confirmed payout, as the agent's x402 payment lands it (delegate TransferChecked + memo), and its paid record. */
async function paid(w) {
  await ensureRecipientAta(w.chain, w.sponsor, w.solver.address, LDR_MINT);
  const sig = await sendIxs(w.chain, w.sponsor, [
    getTransferCheckedInstruction({ source: w.ra, mint: LDR_MINT, destination: await ataFor(w.solver.address, LDR_MINT), authority: w.payout, amount: R, decimals: 6 }, T22),
    { programAddress: MEMO, accounts: [], data: new TextEncoder().encode(memoFor(BOUNTY, SHA)) },
  ]);
  writeFileSync(w.s.state, JSON.stringify({ paid: { [BOUNTY]: { proofSha256: SHA, payTo: w.solver.address, userId: 0, amount: String(R), sig, at: new Date().toISOString() } }, pending: {} }));
  return sig;
}

// Finding 1, reworked. A stolen payout key can still move the reserve out as its delegate (Token-2022 lets a delegate
// transfer), revoke its own allowance, or burn without the memo. None of these is the bounty's burn: the run must refuse
// (exit 1) and record nothing, never report the burn as done. The payout key can no longer touch the close authority.
test('auto: a burn reserve moved out, revoked or burned without the memo by the payout key is refused, not recorded as burned', opts, async () => {
  for (const attack of ['transfer', 'revoke', 'burn without memo']) {
    const w = await armed();
    try {
      await paid(w);
      const supply = w.supply();
      await ensureRecipientAta(w.chain, w.thief, w.thief.address, LDR_MINT);
      const ix = attack === 'transfer' ? getTransferCheckedInstruction({ source: w.ba, mint: LDR_MINT, destination: await ataFor(w.thief.address, LDR_MINT), authority: w.payout, amount: R, decimals: 6 }, T22)
        : attack === 'revoke' ? getRevokeInstruction({ source: w.ba, owner: w.payout }, T22)
        : getBurnCheckedInstruction({ account: w.ba, mint: LDR_MINT, authority: w.payout, amount: R, decimals: 6 }, T22);
      await sendIxs(w.chain, w.thief, [ix]);
      const r = await w.run();
      assert.equal(r.ok, false, `${attack}: the run refuses`);
      assert.match(r.problems.join('\n'), /not an armed burn reserve .* its history holds no burn of 250000000 with memo ldr-burn:b-rehearsal:a{64}.*treat that key as compromised/, attack);
      assert.equal(w.burned(), undefined, `${attack}: nothing recorded as burned`);
      if (attack !== 'burn without memo') assert.equal(w.supply(), supply, `${attack}: nothing burned`);
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  }
});

// The thief's best forgery: one transaction that burns 1 unit, moves the rest out, and carries the right memo. The
// reserve fell by exactly the payout and BurnChecked ran, but a $LDR account rose: not the bounty's burn.
test('auto: a forged burn (burn 1, move the rest, with the right memo) is refused, not recorded', opts, async () => {
  const w = await armed();
  try {
    await paid(w);
    await ensureRecipientAta(w.chain, w.thief, w.thief.address, LDR_MINT);
    await sendIxs(w.chain, w.thief, [
      getBurnCheckedInstruction({ account: w.ba, mint: LDR_MINT, authority: w.payout, amount: 1n, decimals: 6 }, T22),
      getTransferCheckedInstruction({ source: w.ba, mint: LDR_MINT, destination: await ataFor(w.thief.address, LDR_MINT), authority: w.payout, amount: R - 1n, decimals: 6 }, T22),
      { programAddress: MEMO, accounts: [], data: new TextEncoder().encode(`ldr-burn:${BOUNTY}:${SHA}`) },
    ]);
    const r = await w.run();
    assert.equal(r.ok, false);
    assert.match(r.problems.join('\n'), /its history holds no burn of 250000000/);
    assert.equal(w.burned(), undefined);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

// A bounty opened before 12 Dec 2026 has an old-shape burn account (165 bytes, made after the payout by fund-burn,
// no delegate): the agent never burns it and never takes it for done; the fund wallet burns it by hand.
test('auto: an old-shape burn account is refused with the hand-burn hint, never burned or recorded', opts, async () => {
  const w = await armed();
  try {
    await paid(w);
    w.token(w.ba, { amount: R });
    const supply = w.supply();
    const r = await w.run();
    assert.equal(r.ok, false);
    assert.match(r.problems.join('\n'), /old-shape burn account .* the fund wallet burns it \(tx burn b-rehearsal\)/);
    assert.equal(w.supply(), supply);
    assert.equal(w.burned(), undefined);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

// The payout key never holds the close authority: it cannot change it or close the reserve, and nor can the fund wallet
// (close authority locked to the incinerator, ImmutableOwner): the address can never be closed or recreated.
test('nobody can close a burn reserve or change its close authority or owner, the payout key included', opts, async () => {
  const w = await armed();
  try {
    const vault = createNoopSigner(VAULT);
    await assert.rejects(sendIxs(w.chain, w.sponsor, [getSetAuthorityInstruction({ owned: w.ba, owner: w.payout, authorityType: AuthorityType.CloseAccount, newAuthority: w.payout.address }, T22)]), 'payout key: close authority');
    await assert.rejects(w.vaultSend([getSetAuthorityInstruction({ owned: w.ba, owner: vault, authorityType: AuthorityType.CloseAccount, newAuthority: VAULT }, T22)]), 'fund wallet: close authority');
    await assert.rejects(w.vaultSend([getSetAuthorityInstruction({ owned: w.ba, owner: vault, authorityType: AuthorityType.AccountOwner, newAuthority: BURNED_MARK }, T22)]), 'fund wallet: owner (ImmutableOwner)');
    await w.vaultSend([getRevokeInstruction({ source: w.ba, owner: vault }, T22)]);
    await w.vaultSend([getBurnCheckedInstruction({ account: w.ba, mint: LDR_MINT, authority: vault, amount: R, decimals: 6 }, T22)]);
    await assert.rejects(w.vaultSend([getCloseAccountInstruction({ account: w.ba, destination: VAULT, owner: vault }, T22)]), 'fund wallet: close, empty');
    assert.equal((await readTokenAccount(w.chain, w.ba)).closeAuthority, BURNED_MARK);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

// Dust anyone sends to the derivable reserve never blocks the burn, and the burn is exactly the payout, never the dust.
test('auto: dust in the burn reserve: burns exactly the payout, the dust stays, and the burn is found again by its memo', opts, async () => {
  const w = await armed();
  try {
    await paid(w);
    w.token(w.ba, { amount: R + 7n, delegate: w.payout.address, delegatedAmount: R, closeAuthority: BURNED_MARK, immutable: true });
    const supply = w.supply();
    const r = await w.run();
    assert.deepEqual(r.problems, []);
    assert.equal(supply - w.supply(), R);
    assert.equal((await readTokenAccount(w.chain, w.ba)).amount, 7n);
    const first = w.burned().sig;
    const st = JSON.parse(readFileSync(w.s.state, 'utf8')); delete st.burned[BOUNTY]; writeFileSync(w.s.state, JSON.stringify(st));
    assert.equal((await burnReserve({ s: w.s, chain: w.chain, bounty: BOUNTY, payout: w.payout, sponsor: w.sponsor })).sig, first, 'found, not burned again');
    assert.equal(supply - w.supply(), R);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

// Finding 3, reworked. The payout key never holds the close authority, so nothing has to be released before a key
// rotation or a withdrawal: the fund wallet revokes the allowance (or approves a new key) and moves the $LDR back as owner.
test('the fund wallet takes a burn reserve back as owner: re-approve a new key, or revoke and move the $LDR back', opts, async () => {
  const w = await armed();
  try {
    const vault = createNoopSigner(VAULT);
    const vaultAta = await ataFor(VAULT, LDR_MINT);
    await ensureRecipientAta(w.chain, w.sponsor, VAULT, LDR_MINT);
    const { getApproveCheckedInstruction } = await import('@solana-program/token-2022');
    await w.vaultSend([getApproveCheckedInstruction({ source: w.ba, mint: LDR_MINT, delegate: w.thief.address, owner: vault, amount: R, decimals: 6 }, T22)]);
    assert.equal((await readTokenAccount(w.chain, w.ba)).delegate, w.thief.address, 'rotated to a new key in one instruction');
    await w.vaultSend([getRevokeInstruction({ source: w.ba, owner: vault }, T22), getTransferCheckedInstruction({ source: w.ba, mint: LDR_MINT, destination: vaultAta, authority: vault, amount: R, decimals: 6 }, T22)]);
    const ba = await readTokenAccount(w.chain, w.ba);
    assert.deepEqual([ba.amount, ba.delegate, ba.closeAuthority], [0n, null, BURNED_MARK]);
    assert.equal(await w.has(VAULT), R, 'the reserve is back in the fund wallet');
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

// ---- Neon's review of the branch (private review notes, AUTO-REVIEW-neon.md)

// Neon 1. In one transaction a stolen payout key burns R of a worthless mint from a seeded account of its own, closes
// it, recreates the same address as a $LDR account, moves the reserve into it and logs the burn memo. Joined by account
// index alone, that account reads as "$LDR, R before, R after": no $LDR account rose, so burnIn took it for the burn.
test('Neon 1: a reserve moved into an account recreated in the same transaction (fake-mint burn) is not recorded as burned', opts, async () => {
  const w = await armed();
  try {
    await paid(w);
    const { createAddressWithSeed } = await import('@solana/kit');
    const { getMintEncoder, getInitializeAccount3Instruction } = await import('@solana-program/token-2022');
    const { getCreateAccountWithSeedInstruction } = await import('@solana-program/system');
    const fake = (await generateKeyPairSigner()).address;
    w.svm.setAccount({ address: fake, executable: false, lamports: lamports(10_000_000n), programAddress: TOKEN_2022_PROGRAM_ADDRESS, space: 82n, data: getMintEncoder().encode({ mintAuthority: none, supply: R, decimals: 6, isInitialized: true, freezeAuthority: none, extensions: none }) });
    const temp = await createAddressWithSeed({ baseAddress: w.thief.address, seed: 'x', programAddress: TOKEN_2022_PROGRAM_ADDRESS });
    w.svm.setAccount({ address: temp, executable: false, lamports: lamports(2_074_080n), programAddress: TOKEN_2022_PROGRAM_ADDRESS, space: 165n, data: getTokenEncoder().encode({ mint: fake, owner: w.thief.address, amount: R, delegate: none, state: 1, isNative: none, delegatedAmount: 0n, closeAuthority: none, extensions: none }) });
    const supply = w.supply();
    await sendIxs(w.chain, w.thief, [
      getBurnCheckedInstruction({ account: temp, mint: fake, authority: w.thief, amount: R, decimals: 6 }, T22),
      getCloseAccountInstruction({ account: temp, destination: w.thief.address, owner: w.thief }, T22),
      getCreateAccountWithSeedInstruction({ payer: w.thief, newAccount: temp, baseAccount: w.thief, base: w.thief.address, seed: 'x', amount: 2_074_080n, space: 165, programAddress: TOKEN_2022_PROGRAM_ADDRESS }),
      getInitializeAccount3Instruction({ account: temp, mint: LDR_MINT, owner: w.thief.address }, T22),
      getTransferCheckedInstruction({ source: w.ba, mint: LDR_MINT, destination: temp, authority: w.payout, amount: R, decimals: 6 }, T22),
      { programAddress: MEMO, accounts: [{ address: w.payout.address, role: 2, signer: w.payout }], data: new TextEncoder().encode(`ldr-burn:${BOUNTY}:${SHA}`) },
    ]);
    assert.equal(w.supply(), supply, 'no $LDR was burned: the attack transaction landed');
    const r = await w.run();
    assert.equal(r.ok, false, 'the run refuses');
    assert.equal(w.burned(), undefined, 'nothing recorded as burned');
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

// Neon 2. The settlement response was lost (pending without a signature). Anyone can put the reward account in a
// transaction (a lamport transfer) with an unsigned memo naming this payout; newest first, reconcile took it, saved it as
// the payout's signature, and confirm() then refused it on every run for ever, with the real payout landed underneath.
test('Neon 2: a spoofed payout memo on the reward account does not wedge reconcile: the real payout is found', opts, async () => {
  const w = await armed();
  try {
    const { getTransferSolInstruction } = await import('@solana-program/system');
    w.s.rehearsal = { verdict: { amount: String(R) } };
    await ensureRecipientAta(w.chain, w.sponsor, w.solver.address, LDR_MINT);
    const real = await sendIxs(w.chain, w.sponsor, [
      getTransferCheckedInstruction({ source: w.ra, mint: LDR_MINT, destination: await ataFor(w.solver.address, LDR_MINT), authority: w.payout, amount: R, decimals: 6 }, T22),
      { programAddress: MEMO, accounts: [], data: new TextEncoder().encode(memoFor(BOUNTY, SHA)) },
    ]);
    await sendIxs(w.chain, w.thief, [
      getTransferSolInstruction({ source: w.thief, destination: w.ra, amount: 1n }),
      { programAddress: MEMO, accounts: [], data: new TextEncoder().encode(memoFor(BOUNTY, SHA)) },
    ]);
    writeFileSync(w.s.state, JSON.stringify({ paid: {}, pending: { [BOUNTY]: { proofSha256: SHA, payTo: w.solver.address, userId: 0, amount: String(R), at: new Date().toISOString(), sig: null, ataSig: null, lastValidBlockHeight: '0' } } }));
    await w.run();
    const st = JSON.parse(readFileSync(w.s.state, 'utf8'));
    assert.equal(st.paid?.[BOUNTY]?.sig, real, 'the landed payout is recorded');
    assert.equal(st.pending?.[BOUNTY], undefined);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

// Neon 5. Anyone can pre-fund the winner's $LDR account address with SOL (a system-owned account). ensureRecipientAta
// took any existing account for the token account and created nothing, so every payout failed simulation.
test('Neon 5: a recipient token account address pre-funded with SOL is still created', opts, async () => {
  const w = await armed();
  try {
    const ata = await ataFor(w.solver.address, LDR_MINT);
    w.svm.airdrop(ata, lamports(1_000_000n));
    const { sig } = await ensureRecipientAta(w.chain, w.sponsor, w.solver.address, LDR_MINT);
    assert.ok(sig, 'created');
    assert.equal(w.svm.getAccount(ata).programAddress, TOKEN_2022_PROGRAM_ADDRESS);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

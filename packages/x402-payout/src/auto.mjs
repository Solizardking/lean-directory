// The auto payout agent (docs/bounties/PAYOUTS.md, "Auto payouts"): one run pays every bounty with a signed, released
// verdict and burns every confirmed payout's burn reserve, with the payout key and the sponsor key on Kay's laptop.
// Task Scheduler runs it every 5 minutes (installed from the private runbook). Off unless the agent settings file (mainnet.json) has both
// "mainnetEnabled": true and "auto": true. Every refusal or error is logged and makes the run exit 1.
//   node scripts/x402-mainnet.mjs auto --payout-key <file> --sponsor-key <file>
//   node scripts/x402-mainnet.mjs reserve-burn <bounty> --payout-key <file> --sponsor-key <file>   one burn, by hand
import { appendFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { AccountRole } from '@solana/kit';
import { TOKEN_2022_PROGRAM_ADDRESS, getBurnCheckedInstruction } from '@solana-program/token-2022';
import { MEMO_PROGRAM_ADDRESS } from '@x402/svm';
import { sendIxs } from './chain.mjs';
import { readTokenAccount, burnAccountFor, LDR_DECIMALS, BURNED_MARK } from './fund.mjs';
import { cohortIds } from '../../../scripts/sign-verdict.mjs';
import { fileState, takeLock } from './agent.mjs';
import { MAINNET, verifyVerdict, proofPath } from './order.mjs';
import { preflight, agentFor, paidAmount, reserveReady, missingSettings, keyFile, selfTestIds } from './mainnet.mjs';
import { ghApi } from '../../../scripts/sign-verdict.mjs';

const keysMatch = (s, payout, sponsor) => {
  if (payout.address !== s.payout) throw new Error(`--payout-key is ${payout.address}, not X402_PAYOUT_PUBKEY ${s.payout}`);
  if (sponsor.address !== s.sponsor) throw new Error(`--sponsor-key is ${sponsor.address}, not X402_FEE_PAYER ${s.sponsor}`);
};

export const burnMemoFor = (bounty, proofSha256) => `ldr-burn:${bounty}:${proofSha256}`;

/**
 * The successful transaction in `account`'s history that is this bounty's burn: a BurnChecked that lowered the reserve by
 * exactly `amount`, no $LDR account rising, carrying `memo` (which the payout key signs, so a memo alone proves nothing
 * and only the burn and the memo together do). Null if there is none.
 */
async function burnIn(chain, account, mint, amount, memo) {
  for (const sig of await chain.signaturesFor(account)) {
    const st = await chain.txStatus(sig);
    const logs = st.logs ?? [];
    if (!st.found || st.err || !logs.includes('Program log: Instruction: BurnChecked') || (memo && !logs.some((l) => l.includes(memo)))) continue;
    const tb = (st.tokenBalances ?? []).filter((x) => x.mint === mint);
    const own = tb.find((x) => x.address === account);
    if (own && own.pre - own.post === amount && !tb.some((x) => x.post > x.pre)) return sig;
  }
  return null;
}

/**
 * Burn one confirmed payout's burn reserve (fund policy rule 5 as amended 12 Dec 2026): exactly the amount paid (from
 * the agent state, checked against the payout transaction on chain), burned by the payout key as the reserve's
 * delegate, with the memo ldr-burn:<bounty>:<proof sha256> signed by the payout key in the same transaction. The
 * sponsor pays the fee. Done is that confirmed burn, found in the reserve's history; the allowance (exactly one payout,
 * cleared by the burn) is the on-chain cap, so a lost response or a crash can never burn twice.
 */
export async function burnReserve({ s, chain, bounty, payout, sponsor, now = () => new Date().toISOString() }) {
  const amount = await paidAmount(chain, s, bounty); // throws unless the payout is confirmed on chain
  const { proofSha256 } = fileState(s.state).load().paid[bounty];
  const memo = burnMemoFor(bounty, proofSha256);
  const account = await burnAccountFor(s.vault, bounty);
  const state = fileState(s.state);
  const record = (rec) => state.withLock(async () => { const st = state.load(); st.burned = { ...(st.burned ?? {}), [bounty]: rec }; state.save(st); });
  const acc = await readTokenAccount(chain, account);
  if (!acc) throw new Error(`${account} does not exist: ${bounty} was opened without a burn reserve; burn it by hand (tx fund-burn, then tx burn)`);
  if (acc.owner !== s.vault || acc.mint !== s.mint) throw new Error(`${account} is not the fund wallet's $LDR account`);
  if (!acc.immutableOwner) {
    // Old rule 5 (opened before 12 Dec 2026): the fund wallet burns it by hand with tx burn, which sets the burned mark
    // (no memo then). Once that burn is on chain, record it so the run does not refuse this bounty for ever.
    const sig = acc.closeAuthority === BURNED_MARK ? await burnIn(chain, account, s.mint, amount, null) : null;
    if (!sig) throw new Error(`${account} is an old-shape burn account (made after the payout, before 12 Dec 2026): the fund wallet burns it (tx burn ${bounty})`);
    await record({ sig, amount: String(amount), at: now(), note: 'old rule 5: burned by the fund wallet (tx burn)' });
    return { account, amount, sig, found: true };
  }
  if (!reserveReady(acc, payout.address, amount)) {
    // The allowance is gone or changed: either this burn landed (a lost response, a crash before the record), or the
    // payout key moved or revoked the reserve, or the fund wallet withdrew it. Only the burn itself in history is done.
    const sig = await burnIn(chain, account, s.mint, amount, memo);
    if (!sig) throw new Error(`${account} is not an armed burn reserve of ${amount} (holds ${acc.amount}, delegate ${acc.delegate ?? 'none'} for ${acc.delegatedAmount}) and its history holds no burn of ${amount} with memo ${memo}. If the fund wallet did not withdraw it, the payout key moved or revoked it: treat that key as compromised (rotate it, revoke its allowances) and check the ledger (scripts/fund-ledger.mjs)`);
    await record({ sig, amount: String(amount), memo, at: now(), note: 'the burn was already on chain' });
    return { account, amount, sig, found: true };
  }
  const sig = await sendIxs(chain, sponsor, [
    getBurnCheckedInstruction({ account, mint: s.mint, authority: payout, amount, decimals: LDR_DECIMALS }, { programAddress: TOKEN_2022_PROGRAM_ADDRESS }),
    { programAddress: MEMO_PROGRAM_ADDRESS, accounts: [{ address: payout.address, role: AccountRole.READONLY_SIGNER, signer: payout }], data: new TextEncoder().encode(memo) },
  ]);
  await record({ sig, amount: String(amount), memo, at: now() });
  return { account, amount, sig, found: false };
}

/**
 * One run. Returns { ok, problems }; `log(line)` gets every action and refusal. In order: the switches and keys, the run
 * lock (`<state>.auto.lock`: a second run refuses instead of waiting), reconcile of any pending payout, then each open
 * bounty with a verdict signed by the checker key in the served file and no payout yet (preflight, the burn reserve,
 * then the agent's own checks: caps, policy winner, the verdict's payTo), then each confirmed payout's burn.
 */
export async function autoRun({ s, chain, payout, sponsor, fetchImpl = fetch, github = ghApi, network = MAINNET, log = console.log, now }) {
  const problems = [];
  const refuse = (m) => { problems.push(m); log(`REFUSED ${m}`); };
  const done = () => ({ ok: problems.length === 0, problems });
  if (s.mainnetEnabled !== true || s.auto !== true) {
    refuse(`auto is off: the agent settings file (mainnet.json) needs "mainnetEnabled": true and "auto": true (now ${s.mainnetEnabled === true} and ${s.auto === true})`);
    return done();
  }
  const missing = missingSettings(s);
  if (missing.length) { refuse(`settings missing: ${missing.join(', ')}`); return done(); }
  try { keysMatch(s, payout, sponsor); } catch (e) { refuse(e.message); return done(); }
  const lock = `${s.state}.auto.lock`;
  mkdirSync(dirname(s.state), { recursive: true });
  if (!takeLock(lock)) {
    refuse(`another run holds ${lock} (a run that is still going, or a lock without a live pid: check the log, then delete the file)`);
    return done();
  }
  try {
    const state = fileState(s.state);
    const loadVerdicts = async () => (await (await fetchImpl(s.verdictsUrl)).json()).verdicts;
    const agent = (bounty, pf) => agentFor({ cmd: pf ? 'pay' : 'reconcile', s, chain, bounty, payout, sponsor, pf, loadVerdicts, fetchImpl, network, cohort: pf && !/^b-rehearsal/.test(bounty) ? cohortIds(github) : null });

    for (const id of Object.keys(state.load().pending ?? {})) {
      try {
        const r = await (await agent(id, null)).reconcile(id);
        log(`${id}: reconcile ${r}`);
        if (r === 'pending') refuse(`${id}: the payout is still pending; the next run reconciles it again`);
      } catch (e) { refuse(`${id}: reconcile: ${e.message}`); }
    }

    let served = null;
    try { served = await loadVerdicts(); if (!Array.isArray(served)) throw new Error('has no verdicts list'); } catch (e) { served = null; refuse(`the verdict file ${s.verdictsUrl}: ${e.message}`); }
    const ids = [...s.bounties.filter((b) => ['open', 'in-progress'].includes(b.status) && b.reward_ldr != null).map((b) => b.id), ...selfTestIds(s)];
    for (const id of served ? ids : []) {
      try {
        let signed = false;
        for (const v of served) if (v?.bounty === id && v.network === network && (await verifyVerdict(v, s.checkerPubkey))) signed = true;
        if (!signed || state.load().paid?.[id]) continue; // no verdict yet, or paid (its burn is below)
        const pf = await preflight({ chain, fetchImpl, s, bounty: id, verdicts: served, github, network });
        const ba = await readTokenAccount(chain, await burnAccountFor(s.vault, id));
        const ready = pf.amount != null && reserveReady(ba, s.payout, pf.amount) && ba.owner === s.vault && ba.mint === s.mint;
        pf.checks.push({ name: 'burn_reserve', ok: ready, detail: ready ? `holds ${ba.amount}; payout key its delegate for exactly ${pf.amount}; close authority locked to the incinerator` : `${await burnAccountFor(s.vault, id)} is not an armed burn reserve of ${pf.amount} (${ba ? `holds ${ba.amount}, delegate ${ba.delegate ?? 'none'} for ${ba.delegatedAmount}, close authority ${ba.closeAuthority ?? 'the fund wallet'}, immutable owner ${ba.immutableOwner ? 'yes' : 'no'}` : 'missing'}): a new bounty is opened with tx open (2x bought); one whose reward account was armed before 12 Dec 2026 keeps the old rule 5, so pay it by hand (preflight, pay) and burn it with tx fund-burn and tx burn` });
        const failed = pf.checks.filter((c) => !c.ok);
        if (failed.length) { refuse(`${id}: not paid: ${failed.map((c) => `${c.name}: ${c.detail}`).join('; ')}`); continue; }
        const v = pf.verdict;
        const out = await (await agent(id, pf)).pay({ url: `${s.origin}${proofPath(id, v.proofSha256, v.pr)}`, verdict: v, payoutTxt: v.payTo });
        log(`${id}: PAID ${out.amount} raw $LDR to ${v.payTo} (pull request ${v.pr}, proof ${v.proofSha256}), sig ${out.sig}${out.ataSig ? `, solver token account ${out.ataSig}` : ''}, sponsor lamports ${out.lamports}`);
      } catch (e) { refuse(`${id}: ${e.message}`); }
    }

    const st = state.load();
    for (const id of Object.keys(st.paid ?? {})) {
      if (st.burned?.[id]) continue;
      try {
        const r = await burnReserve({ s, chain, bounty: id, payout, sponsor, now });
        log(r.found ? `${id}: the burn is already on chain (${r.account}, sig ${r.sig}); recorded` : `${id}: BURNED ${r.amount} raw $LDR from ${r.account}, sig ${r.sig}`);
      } catch (e) { refuse(`${id}: not burned: ${e.message}`); }
    }
  } catch (e) {
    refuse(`run stopped: ${e.message}`);
  } finally {
    rmSync(lock, { force: true });
  }
  return done();
}

/** The CLI side: key files, the mainnet RPC, and a log file beside the agent state (`auto.log`). Exit 0 or 1. */
export async function autoCli(cmd, s, f, bounty, { mainnetChain }) {
  const logFile = s.state ? join(dirname(s.state), 'auto.log') : null;
  const log = (m) => {
    const line = `${new Date().toISOString()} ${cmd}${cmd === 'auto' ? '' : ` ${bounty}`} ${m}`;
    console.log(line);
    if (logFile) { mkdirSync(dirname(logFile), { recursive: true }); appendFileSync(logFile, `${line}\n`); }
  };
  try {
    if (!f['payout-key'] || !f['sponsor-key']) throw new Error('--payout-key and --sponsor-key are required');
    const [payout, sponsor] = [await keyFile(f['payout-key']), await keyFile(f['sponsor-key'])];
    if (cmd === 'auto') {
      const on = s.mainnetEnabled === true && s.auto === true;
      const r = await autoRun({ s, chain: on ? await mainnetChain() : null, payout, sponsor, log });
      log(r.ok ? 'run done, nothing refused' : `run done, ${r.problems.length} refused (exit 1)`);
      return r.ok ? 0 : 1;
    }
    if (s.mainnetEnabled !== true) throw new Error('mainnet payouts are off: reserve-burn needs "mainnetEnabled": true in the agent settings file (mainnet.json)');
    keysMatch(s, payout, sponsor);
    const r = await burnReserve({ s, chain: await mainnetChain(), bounty, payout, sponsor });
    log(r.found ? `the burn is already on chain (${r.account}, sig ${r.sig}); recorded` : `BURNED ${r.amount} raw $LDR from ${r.account}, sig ${r.sig}`);
    return 0;
  } catch (e) {
    log(`REFUSED ${e.message}`);
    return 1;
  }
}

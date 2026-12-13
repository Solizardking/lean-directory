import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, totals, unexplained, FUND, seededAddress, bountyAccounts } from "../fund-ledger.mjs";

const tx = (keys, pre, post, logs = [], err = null) => ({
  blockTime: 1796810000,
  transaction: { signatures: ["sig"], message: { accountKeys: keys.map((pubkey) => ({ pubkey })) } },
  meta: { preBalances: pre, postBalances: post, logMessages: logs, err },
});
const X = "Signer1111", Y = "Elsewhere111";
// A pump.fun instruction as the chain logs it: inside the pump fee program's own invoke frame.
const pumpLog = (ix) => ["Program pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ invoke [1]", `Program log: Instruction: ${ix}`, "Program pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ success"];

test("classifies each kind from balance changes and logs", () => {
  const rows = [
    classify(tx([X, FUND.feePda], [9e9, 0], [9e9, 4e9], pumpLog("DistributeCreatorFees"))),
    classify(tx([FUND.wallet, FUND.feePda], [0, 4e9], [3e9, 1e9], pumpLog("ClaimSocialFeePdaV2"))),
    classify(tx([FUND.wallet, Y], [3e9, 0], [1e9, 2e9])),
    classify(tx([X, FUND.wallet], [5, 1e9], [4, 1e9 + 1])),
    classify(tx([FUND.wallet, Y], [3e9, 0], [1e9, 2e9], [], { InstructionError: [0, "x"] })),
  ];
  assert.deepEqual(rows.map((r) => r.kind), ["fees-in", "claim", "out", "dust", "failed"]);
  assert.equal(rows[2].to, Y);
  // the failed transaction's wallet loss is wallet SOL spent too (fix check FC05b)
  assert.deepEqual(totals(rows), { feesIn: 4e9, claimed: 3e9, spentOut: 4e9, boughtLdr: 0, soldLdr: 0, otherIn: 0, dustTxs: 1 });
});

test("an outgoing transfer is never counted as dust or income", () => {
  const r = classify(tx([FUND.wallet, Y], [1e9, 0], [1e9 - 500, 500]));
  assert.equal(r.kind, "out");
  assert.equal(r.lamports, 500);
});

test("a swap into the coin is a buy, not a spend", () => {
  const t = tx([FUND.wallet, Y], [6e9, 0], [1e9, 5e9]);
  t.meta.preTokenBalances = [];
  t.meta.postTokenBalances = [{ owner: FUND.wallet, mint: FUND.mint, uiTokenAmount: { amount: "8636351175924" } }];
  const r = classify(t);
  assert.equal(r.kind, "buy");
  assert.equal(r.lamports, 5e9);
  assert.equal(r.tokens, "8636351175924");
  assert.equal(totals([r]).spentOut, 0);
});

// Shape of 29f31C… (10 Dec 2026), the real lock: the fund signs Streamflow Create; the contract FHGbw… and its escrow
// 9n1Mr… (Streamflow's PDA ["strm", contract], holding itself) are created; all but 1 raw unit of $LDR goes to the escrow.
const META = "FHGbwNN8nyTgRTZ4KPUsCjYQnmfd1rSB57YsxGM923kb", ESCROW = "9n1MrZn6gFBaocA4xc9faEGDXuP2QxySWfWTUVtEfX1u", ATA = "5Zx5vbZnURVErDQWfnbsbhfWaviUy9irAHLWLZPbGMnE";
const STRM = "strmRqUCoQUgGUan5YhzUZa6KqdzwX5L6FpUxfmKg5m";
const lockTx = ({ escrow = ESCROW, metaPre = 0, escrowOwner = escrow, to = "16879272100463" } = {}) => {
  const t = tx([FUND.wallet, META, ATA, escrow, STRM], [125035568164, metaPre, 1513840, 0, 1], [124680452939, 353172400, 1513840, 754475, 1]);
  t.meta.preTokenBalances = [{ accountIndex: 2, owner: FUND.wallet, mint: FUND.mint, uiTokenAmount: { amount: "16879272100464" } }];
  t.meta.postTokenBalances = [{ accountIndex: 2, owner: FUND.wallet, mint: FUND.mint, uiTokenAmount: { amount: "1" } }, { accountIndex: 3, owner: escrowOwner, mint: FUND.mint, uiTokenAmount: { amount: to } }];
  return t;
};

test("moving $LDR into a Streamflow lock is a lock, not a sell, and still needs a written entry", () => {
  const r = classify(lockTx());
  assert.equal(r.kind, "lock");
  assert.equal(r.tokens, "16879272100463");
  assert.equal(r.lamports, 355115225);
  assert.equal(totals([r]).soldLdr, 0);
  assert.deepEqual(unexplained([r], []).map((x) => x.kind), ["lock"]);
});

test("a lock is trusted only when the $LDR reached Streamflow's own escrow for a contract created in the same transaction", () => {
  const other = "Bther1111111111111111111111111111111111111";
  { const r = classify(lockTx({ escrow: other })); assert.ok(["sell", "out"].includes(r.kind), "not Streamflow's PDA for the contract"); assert.equal(unexplained([r], []).length, 1); }
  { const r = classify(lockTx({ metaPre: 5 })); assert.ok(["sell", "out"].includes(r.kind), "the contract was not created here"); assert.equal(unexplained([r], []).length, 1); }
  { const r = classify(lockTx({ escrowOwner: FUND.wallet })); assert.ok(["sell", "out"].includes(r.kind), "the escrow does not hold itself"); assert.equal(unexplained([r], []).length, 1); }
  { const r = classify(lockTx({ to: "1" })); assert.ok(["sell", "out"].includes(r.kind), "most of the $LDR went elsewhere"); assert.equal(unexplained([r], []).length, 1); }
});

// Shape of 4uCQigw4… (13 Dec 2026), the escrow rehearsal open: 1 $LDR from the fund's account into vault B9dAW…, held
// by escrow C8zp…, both created here, with the escrow program in the transaction. Bug caught: it was read as a $LDR sale.
const VAULT = "B9dAWMg9LeFHxQBvs8BKzHfhCCVJPsvnkZb7gXhvHomk", ESC = "C8zpAU3bCSUz7koH7wr2nDpyekZtbkeX68vsyarkWgz3", EPROG = "VgcGtHzPR83hQ9Fq1BL3zDtq9M5SXoMEhhtBgnuTbRA";
const openTx = ({ escPre = 0, prog = EPROG, owner = ESC, to = "1000000" } = {}) => {
  const t = tx([FUND.wallet, ATA, VAULT, ESC, prog], [100e9, 1513840, 0, escPre, 1], [100e9 - 2814650, 1513840, 754475, escPre + 1565600, 1]);
  t.meta.preTokenBalances = [{ accountIndex: 1, owner: FUND.wallet, mint: FUND.mint, uiTokenAmount: { amount: "34863817276" } }];
  t.meta.postTokenBalances = [{ accountIndex: 1, owner: FUND.wallet, mint: FUND.mint, uiTokenAmount: { amount: "34862817276" } }, { accountIndex: 2, owner, mint: FUND.mint, uiTokenAmount: { amount: to } }];
  return t;
};
test("opening a bounty escrow is an escrow row, not a sell, and still needs a written entry", () => {
  const r = classify(openTx());
  assert.equal(r.kind, "escrow");
  assert.equal(r.tokens, "1000000");
  assert.equal(r.lamports, 2814650);
  assert.equal(totals([r]).soldLdr, 0);
  assert.deepEqual(unexplained([r], []).map((x) => x.kind), ["escrow"]);
  for (const [why, o] of [["no escrow program", { prog: "Bther1111111111111111111111111111111111111" }], ["escrow not created here", { escPre: 5 }], ["vault held by the wallet", { owner: FUND.wallet }], ["not all of it", { to: "1" }]]) {
    const x = classify(openTx(o)); assert.notEqual(x.kind, "escrow", why); assert.equal(unexplained([x], []).length, 1, why);
  }
});

test("a claim that also sends SOL or $LDR out is claim_and_out, needs a written entry, and counts both ways", () => {
  const LOGS = pumpLog("ClaimSocialFeePdaV2");
  const plain = classify(tx([FUND.wallet, FUND.feePda], [0, 10e9], [10e9 - 5000, 0], LOGS));
  assert.equal(plain.kind, "claim");
  const Y = "Elsewhere111";
  const hidden = classify(tx([FUND.wallet, FUND.feePda, Y], [0, 10e9, 0], [0.1e9 - 5000, 0, 9.9e9], LOGS));
  assert.equal(hidden.kind, "claim_and_out");
  assert.equal(hidden.lamports, 9.9e9);
  assert.equal(hidden.claimed, 10e9);
  assert.equal(hidden.to, Y);
  assert.deepEqual(unexplained([hidden], []).map((r) => r.kind), ["claim_and_out"]);
  const t = totals([hidden]);
  assert.equal(t.claimed, 10e9);
  assert.equal(t.spentOut, 9.9e9);
  // $LDR leaving the wallet inside a claim, even into one of its bounty accounts, is not hidden either
  const f = { ...FUND, accounts: bountyAccounts(["b-001"]) };
  const R = seededAddress(FUND.wallet, "lean-bounty:b-001");
  const withLdr = tx([FUND.wallet, FUND.feePda, ATA, R], [0, 10e9, 2e6, 2e6], [10e9 - 5000, 0, 2e6, 2e6], LOGS);
  withLdr.meta.preTokenBalances = [{ accountIndex: 2, owner: FUND.wallet, mint: FUND.mint, uiTokenAmount: { amount: "500" } }, { accountIndex: 3, owner: FUND.wallet, mint: FUND.mint, uiTokenAmount: { amount: "0" } }];
  withLdr.meta.postTokenBalances = [{ accountIndex: 2, owner: FUND.wallet, mint: FUND.mint, uiTokenAmount: { amount: "0" } }, { accountIndex: 3, owner: FUND.wallet, mint: FUND.mint, uiTokenAmount: { amount: "500" } }];
  const r = classify(withLdr, f);
  assert.equal(r.kind, "claim_and_out");
  assert.equal(r.tokens, "500");
});

test("$LDR sent in with no SOL out is in-ldr, not a buy, and needs no entry", () => {
  const t = tx([X, FUND.wallet], [5e9, 1e9], [5e9 - 5000, 1e9]);
  t.meta.preTokenBalances = [];
  t.meta.postTokenBalances = [{ accountIndex: 1, owner: FUND.wallet, mint: FUND.mint, uiTokenAmount: { amount: "1" } }];
  const r = classify(t);
  assert.equal(r.kind, "in-ldr");
  assert.deepEqual(unexplained([r], []), []);
});

test("money out with no written entry is reported", () => {
  const rows = [{ sig: "a", kind: "buy" }, { sig: "b", kind: "out" }, { sig: "c", kind: "claim" }];
  assert.deepEqual(unexplained(rows, [{ sig: "a" }]).map((r) => r.sig), ["b"]);
});

// ---- bounty reward and burn accounts (docs/bounties/PAYOUTS.md): rows the wallet-only scan would not see

test("reward and burn accounts derive as createAddressWithSeed(fund wallet, seed, Token-2022)", () => {
  // Reference values from @solana/kit createAddressWithSeed (packages/x402-payout/src/fund.mjs), 11 Dec 2026.
  assert.equal(seededAddress(FUND.wallet, "lean-bounty:b-001"), "2RfgTx8u7GWQAehzX9R449YFSuJUTFxg8gixsNT4sDVy");
  assert.equal(seededAddress(FUND.wallet, "lean-burn:b-001"), "8sfi7xHagYS3ff7yEwDUBWYGKAxeYBB4MCmQSYSG4mdW");
  assert.equal(seededAddress(FUND.wallet, "lean-bounty:b-rehearsal"), "84Nk9eAMTHNW32qQeURVm5ctB2ZEGEmwXxfgYyKMXCvV");
  assert.deepEqual(Object.values(bountyAccounts(["b-001"])), [{ bounty: "b-001", role: "reward" }, { bounty: "b-001", role: "burn" }]);
});

test("each payout step is its own kind, from the bounty accounts' own balance changes", () => {
  const f = { ...FUND, accounts: bountyAccounts(["b-001"]) };
  const R = seededAddress(FUND.wallet, "lean-bounty:b-001"), B = seededAddress(FUND.wallet, "lean-burn:b-001");
  const VAULT_ATA = "VaultAta1111", SOLVER_ATA = "SolverAta111", SPONSOR = "Sponsor11111", PAYOUT_KEY = "PayoutKey111";
  const bal = (i, amount, owner = FUND.wallet) => ({ accountIndex: i, owner, mint: FUND.mint, uiTokenAmount: { amount } });
  const T = (keys, pre, post, preTokenBalances, postTokenBalances) => { const t = tx(keys, pre, post); Object.assign(t.meta, { preTokenBalances, postTokenBalances }); return t; };
  const burnTx = T([FUND.wallet, B], [1e9, 2e6], [1e9 - 5000, 2e6], [bal(1, "500")], [bal(1, "0")]);
  burnTx.transaction.message.instructions = [{ programId: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", parsed: { type: "burnChecked", info: { account: B, mint: FUND.mint, authority: FUND.wallet, tokenAmount: { amount: "500" } } } }];
  const rows = [
    // open: the wallet creates the reward account (rent) and approves the payout key
    classify(T([FUND.wallet, R], [1e9, 0], [1e9 - 1_985_880, 1_980_880], [], [bal(1, "0")]), f),
    // reward buy: the vault moves the filled order's $LDR from its own account into the reward account
    classify(T([FUND.wallet, VAULT_ATA, R], [1e9, 2e6, 2e6], [1e9 - 5000, 2e6, 2e6], [bal(1, "700"), bal(2, "0")], [bal(1, "200"), bal(2, "500")]), f),
    // payout: sponsor pays the fee, the payout key moves the reward as delegate; the wallet is not in the transaction
    classify(T([SPONSOR, PAYOUT_KEY, R, SOLVER_ATA], [5e7, 0, 2e6, 2e6], [5e7 - 10_000, 0, 2e6, 2e6], [bal(2, "500"), bal(3, "0", "Solver")], [bal(2, "0"), bal(3, "500", "Solver")]), f),
    classify(T([FUND.wallet, B], [1e9, 0], [1e9 - 1_985_880, 1_980_880], [], [bal(1, "0")]), f),
    classify(T([FUND.wallet, VAULT_ATA, B], [1e9, 2e6, 2e6], [1e9 - 5000, 2e6, 2e6], [bal(1, "500"), bal(2, "0")], [bal(1, "0"), bal(2, "500")]), f),
    // burn: the vault's own BurnChecked on the burn account (jsonParsed instruction)
    classify(burnTx, f),
  ];
  assert.deepEqual(rows.map((r) => r.kind), ["bounty_account", "reward_buy", "payout", "burn_account", "buy", "burn"]);
  assert.ok(rows.every((r) => r.bounty === "b-001"));
  assert.deepEqual(rows.map((r) => r.tokens ?? null), [null, "500", "500", null, "500", "500"]);
  assert.deepEqual(rows.map((r) => r.lamports), [1_985_880, 5000, 10_000, 1_985_880, 5000, 5000]);
  assert.equal(rows[2].payer, SPONSOR);
  // a transfer of the wallet's $LDR into a reward account is never read as a sell
  assert.ok(!rows.some((r) => r.kind === "sell"));
  // every step needs a written entry; with entries for all of them, nothing is unexplained
  assert.equal(unexplained(rows.map((r, i) => ({ ...r, sig: `s${i}` })), []).length, 6);
  assert.equal(unexplained(rows.map((r, i) => ({ ...r, sig: `s${i}` })), rows.map((_, i) => ({ sig: `s${i}` }))).length, 0);
  const t = totals(rows);
  assert.equal(t.spentOut, 1_985_880 * 2 + 5000);
  assert.equal(t.boughtLdr, 10_000);
  // fund-burn on mainnet creates the burn account and moves the vault's own $LDR into it in one transaction: that buys
  // nothing (the swap is its own row), so it is burn_account, not a buy (public audit P2-1, uA7HEm2q, 12 Dec 2026)
  const fundBurn = classify(T([FUND.wallet, VAULT_ATA, B], [1e9, 2e6, 0], [1e9 - 1_985_880, 2e6, 1_980_880], [bal(1, "700")], [bal(1, "200"), bal(2, "500")]), f);
  assert.deepEqual([fundBurn.kind, fundBurn.tokens, fundBurn.lamports, fundBurn.bounty], ["burn_account", "500", 1_985_880, "b-001"]);
  // mainnet tx open likewise creates the reward account and moves the vault's own $LDR into it: no buy (Neon F4), so
  // its SOL is rent and fee spent, never counted as SOL used to buy $LDR
  const open = classify(T([FUND.wallet, VAULT_ATA, R], [1e9, 2e6, 0], [1e9 - 1_985_880, 2e6, 1_980_880], [bal(1, "700")], [bal(1, "200"), bal(2, "500")]), f);
  assert.deepEqual([open.kind, open.tokens, open.lamports, open.bounty], ["bounty_account", "500", 1_985_880, "b-001"]);
  assert.equal(totals([open]).boughtLdr, 0);
  // anyone may send $LDR to a public bounty account; with the fund wallet not in the transaction that is money in,
  // not a buy that needs a spends entry (Neon F8)
  const dust = classify(T([Y, "YAta11111", R], [1e9, 2e6, 2e6], [1e9 - 5000, 2e6, 2e6], [bal(1, "9", Y), bal(2, "0")], [bal(1, "8", Y), bal(2, "1")]), f);
  assert.equal(dust.kind, "in-ldr");
  assert.equal(unexplained([dust], []).length, 0);
  // a degraded RPC answer is refused, never written as a 1970 row (Neon F14)
  assert.throws(() => classify({ ...tx([FUND.wallet], [1], [1]), meta: null }, f), /no meta or block time/);
  assert.throws(() => classify({ ...tx([FUND.wallet], [1], [1]), blockTime: null }, f), /no meta or block time/);
  // without the bounty accounts (the old wallet-only scan) the reward buy is just a fee paid out
  assert.equal(classify(T([FUND.wallet, VAULT_ATA, R], [1e9, 2e6, 2e6], [1e9 - 5000, 2e6, 2e6], [bal(1, "700"), bal(2, "0")], [bal(1, "200"), bal(2, "500")])).kind, "out");
});

// Fund policy rule 5 as amended 12 Dec 2026: open funds the reward account and the burn reserve in one transaction; after
// the payout the payout key burns the reserve as its delegate (sponsor pays the fee) and sets the burned mark.
test("the 12 Dec shape: open with its burn reserve, and the payout key's burn, are their own kinds", () => {
  const f = { ...FUND, accounts: bountyAccounts(["b-001"]) };
  const R = seededAddress(FUND.wallet, "lean-bounty:b-001"), B = seededAddress(FUND.wallet, "lean-burn:b-001");
  const VAULT_ATA = "VaultAta1111", SPONSOR = "Sponsor11111", PAYOUT_KEY = "PayoutKey111", THIEF_ATA = "ThiefAta1111";
  const RENT = 2_074_080;
  const bal = (i, amount, owner = FUND.wallet) => ({ accountIndex: i, owner, mint: FUND.mint, uiTokenAmount: { amount } });
  const T = (keys, pre, post, preTokenBalances, postTokenBalances, instructions = []) => {
    const t = tx(keys, pre, post); Object.assign(t.meta, { preTokenBalances, postTokenBalances }); t.transaction.message.instructions = instructions; return t;
  };
  const burnIx = (authority, amount) => ({ programId: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", parsed: { type: "burnChecked", info: { account: B, mint: FUND.mint, authority, tokenAmount: { amount } } } });
  // open: rent for both accounts and the fee from the wallet; 500 into each from the wallet's own $LDR account
  const open = classify(T([FUND.wallet, VAULT_ATA, R, B], [1e9, 2e6, 0, 0], [1e9 - 2 * RENT - 5000, 2e6, RENT, RENT], [bal(1, "1000")], [bal(1, "0"), bal(2, "500"), bal(3, "500")]), f);
  assert.equal(open.kind, "bounty_account", "the reward and the reserve come from $LDR the vault already had: no buy");
  assert.deepEqual(open.legs, [{ kind: "bounty_account", bounty: "b-001", tokens: "500" }, { kind: "burn_reserve", bounty: "b-001", tokens: "500" }]);
  assert.equal(open.lamports, 2 * RENT + 5000);
  // the payout key's burn: the sponsor pays the fee, the wallet is not in the transaction
  const burn = classify(T([SPONSOR, PAYOUT_KEY, B], [5e7, 0, RENT], [5e7 - 10_000, 0, RENT], [bal(2, "500")], [bal(2, "0")], [burnIx(PAYOUT_KEY, "500")]), f);
  assert.deepEqual([burn.kind, burn.bounty, burn.tokens, burn.lamports, burn.payer], ["delegate_burn", "b-001", "500", 10_000, SPONSOR]);
  // the payout key moving the reserve anywhere but into a burn is money out, never a burn
  const moved = classify(T([SPONSOR, PAYOUT_KEY, B, THIEF_ATA], [5e7, 0, RENT, RENT], [5e7 - 5000, 0, RENT, RENT], [bal(2, "500"), bal(3, "0", "Thief")], [bal(2, "0"), bal(3, "500", "Thief")]), f);
  assert.equal(moved.kind, "out");
  // Neon 9c: the same drain with the reserve loaded through an address lookup table still names the bounty
  const viaTable = T([SPONSOR, PAYOUT_KEY, THIEF_ATA], [5e7, 0, RENT], [5e7 - 5000, 0, RENT], [bal(3, "500"), bal(2, "0", "Thief")], [bal(3, "0"), bal(2, "500", "Thief")]);
  viaTable.meta.preBalances.push(RENT); viaTable.meta.postBalances.push(RENT);
  viaTable.meta.loadedAddresses = { writable: [B], readonly: [] };
  assert.deepEqual([classify(viaTable, f).kind, classify(viaTable, f).bounty], [moved.kind, moved.bounty]);
  const rows = [open, burn, moved].map((r, i) => ({ ...r, sig: `s${i}` }));
  assert.equal(unexplained(rows, []).length, 3, "each needs a written entry");
  assert.equal(unexplained(rows, [{ sig: "s0", bounty: "b-001" }, { sig: "s1" }, { sig: "s2" }]).length, 0);
  // the sponsor's SOL left the wallet once already (its float, an `out` row): the burn fee is not counted again
  assert.equal(totals([open, burn]).spentOut, 2 * RENT + 5000, "the open's rent and fee are spent; the delegate burn's fee is the sponsor's");
  assert.equal(totals([open, burn]).boughtLdr, 0);
});

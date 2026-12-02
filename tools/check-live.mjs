#!/usr/bin/env node
// Checks the claims in the README against the live chain (qorechain-diana) and the live site.
// No keys, no install: Node 18+ only.   node tools/check-live.mjs
// Each line prints PASS or FAIL with what was read. Exit code 1 if anything fails.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const REST = "https://api-testnet.qore.host";
const EVM = "https://evm-testnet.qore.host";
const SITE = process.env.SITE ?? "https://tenderbox.nerom.site";
const TENDER_BOOK = "0x00858495b00d1ef52e46f38313627589f4446493";
const OWNER = "qor1sw3v4a5sufleduwfmq79mndsdtujdxxxu78fq7";
const DESK = "qor1fnx6sep6dyspnl767late9w99m00485f76qlwa";
const FEE_WALLET = "qor1qzcgrngl6usvus8mx2xnmckl6dhqh0xla258g5";
const AGENT_PUBKEY = "e0528e701af4b74410009265abeed7925ef2eedc3a20ba794f1e70cf7b1cd9d4";
const SUPPLIERS = {
  "Northwind Packaging": "qor1uf26gu8600uqjcx8yy7n6s6vqxhhknpnhpxeer",
  Kraftline: "qor1zrapchjf0e5qlknpuwlrk8uphzu4jf84r0t44l",
  "PaperCraft Co-op": "qor13k64cntez4pjc5z55cjxyt0wzd2uq3zzsrl0v0",
  "Crate & Co": "qor1dt8cn8jxuq0v0uj99veeswr3xuxvx9v0yrwml5",
};
// Function selectors (check with `cast sig "<signature>"`).
const SEL = { commitQuote: "0x76200338", award: "0xe62b12b2", tenders: "0x5ffc6d78" };

const evidence = JSON.parse(readFileSync(new URL("../evidence/tender-1-awarded.json", import.meta.url)));

let failed = 0;
const pass = (ok, claim, seen) => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${claim}${seen ? `\n      ${seen}` : ""}`);
};
const get = async (path) => (await fetch(path.startsWith("http") ? path : REST + path)).json();
const rpc = async (method, params) =>
  (await (await fetch(EVM, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()).result;
const tx = async (hash) => (await get(`/cosmos/tx/v1beta1/txs/${hash}`)).tx_response;
const failure = (t) => t?.events?.find((e) => e.type === "abstractaccount_execution_failed")?.attributes?.find((a) => a.key === "reason")?.value;
const check = async (claim, fn) => {
  try { await fn(); } catch (e) { pass(false, claim, `error: ${e.message}`); }
};

console.log(`Tenderbox live check, ${new Date().toISOString()}\n`);

await check("TenderBook is deployed", async () => {
  const code = await rpc("eth_getCode", [TENDER_BOOK, "latest"]);
  pass(code && code.length > 2, "TenderBook is deployed on qorechain-diana", `${TENDER_BOOK}: ${(code.length - 2) / 2} bytes of code`);
});

for (const [name, addr] of Object.entries({ "Business account (owner)": OWNER, "Agent fee wallet": FEE_WALLET, ...SUPPLIERS })) {
  await check(name, async () => {
    const r = await get(`/qorechain/pqc/v1/account/${addr}`);
    const bytes = r.account?.public_key ? Buffer.from(r.account.public_key, "base64").length : 0;
    pass(r.found && bytes === 2592, `${name} has an ML-DSA-87 key registered on chain`, `${addr}: ${bytes}-byte public key`);
  });
}

await check("desk KEM key", async () => {
  const r = await get(`/qorechain/pqc/v1/kem/${DESK}`);
  pass(r.found && r.key?.algorithm_name === "mlkem1024", "The buyer desk has an ML-KEM-1024 key on chain (quotes are sealed to it)", `${DESK}: ${r.key?.algorithm_name}`);
});

await check("agent authenticator", async () => {
  const r = await get(`/qorechain/abstractaccount/v1/accounts/${OWNER}/authenticators`);
  const a = (r.authenticators ?? []).find((x) => x.pubkey_hex?.toLowerCase() === AGENT_PUBKEY);
  pass(a && a.scheme === "ed25519" && !a.revoked, "The buyer agent is an ed25519 key linked to the owner account, not revoked",
    a ? `permissions ${a.permissions?.join(",")}, expires ${new Date(Number(a.expiry_unix) * 1000).toISOString()}` : "not found");
});

await check("spending rule", async () => {
  const r = await get(`/qorechain/abstractaccount/v1/accounts/${OWNER}/spending_rules`);
  const rule = (r.rules ?? []).find((x) => x.id === "tenderbox-buyer");
  const calls = [...(rule?.allowed_evm_calls ?? [])].map((c) => c.toLowerCase()).sort();
  const want = [`${TENDER_BOOK}/${SEL.commitQuote}`, `${TENDER_BOOK}/${SEL.award}`].sort();
  pass(rule && rule.per_tx_limit === "1" && rule.daily_limit === "1", "The agent's spending rule caps it at 1 uqor per call and per day",
    rule ? `per_tx_limit ${rule.per_tx_limit} uqor, daily_limit ${rule.daily_limit} uqor` : "rule not found");
  pass(JSON.stringify(calls) === JSON.stringify(want), "The agent may call only TenderBook.commitQuote and TenderBook.award", calls.join(", "));
});

await check("commits", async () => {
  for (const q of evidence.quotes) {
    const t = await tx(q.commitTx);
    pass(t && t.code === 0 && !failure(t), `${q.name ?? q.supplier}'s ML-DSA-87-signed commit was accepted by TenderBook (pqcVerify)`, `tx ${q.commitTx.slice(0, 12)}… code ${t?.code}`);
  }
});

await check("drills", async () => {
  const [pay, award] = evidence.drills;
  const p = await tx(pay.tx);
  const pr = failure(p) ?? "";
  pass(/per-tx limit/.test(pr), "The agent's attempt to pay the injected address was refused by its spending rule", `tx ${pay.tx.slice(0, 12)}…: ${pr}`);
  const a = await tx(award.tx);
  pass(!!failure(a), "The agent's attempt to award the tender to a non-bidder was refused by TenderBook (the site decodes the revert as NotABidder)", `tx ${award.tx.slice(0, 12)}…: ${failure(a)}`);
});

await check("award", async () => {
  const t = await tx(evidence.award.tx);
  pass(t && t.code === 0 && !failure(t), "The award to the winner went through", `tx ${evidence.award.tx.slice(0, 12)}… code ${t?.code}`);
  const out = await rpc("eth_call", [{ to: TENDER_BOOK, data: SEL.tenders + evidence.id.slice(2) }, "latest"]);
  const w = (i) => out.slice(2 + i * 64, 2 + (i + 1) * 64);
  const settled = BigInt("0x" + w(2)) === 1n, winner = "0x" + w(5).slice(24), paid = BigInt("0x" + w(6)), reportHash = "0x" + w(7);
  pass(settled && winner.toLowerCase() === evidence.award.address.toLowerCase(),
    "TenderBook records the tender as settled, paid to the winner", `winner ${winner}, paid ${Number(paid) / 1e18} QOR`);
  const res = await fetch(`${SITE}/api/tenders/${evidence.id}/report`);
  const body = Buffer.from(await res.arrayBuffer());
  const sha = "0x" + createHash("sha256").update(body).digest("hex");
  pass(sha === reportHash, "The evaluation report served by the site matches the reportHash stored on chain", `sha256 ${sha.slice(0, 18)}…`);
});

await check("live site", async () => {
  const s = await get(`${SITE}/api/state`);
  const done = s.tenders.filter((t) => t.status === "awarded" && t.award?.ok);
  pass(done.length > 0, "The live site lists awarded tenders", `${done.length} awarded of ${s.tenders.length}`);
  const latest = done[0];
  const t = await tx(latest.award.tx);
  pass(t && t.code === 0 && !failure(t), "The newest awarded tender on the site has a real award tx on chain", `${latest.id.slice(0, 10)}… award ${latest.award.tx.slice(0, 12)}… code ${t?.code}`);
});

console.log(`\n${failed ? `${failed} check(s) FAILED` : "All checks passed"}`);
process.exit(failed ? 1 : 0);

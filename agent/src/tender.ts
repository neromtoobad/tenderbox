// tender.ts: one sealed tender, end to end, on qorechain-diana.
//
//  1. The owner's sentence becomes a spec (buyer model).
//  2. The owner opens the tender on TenderBook and locks the deposit (owner EVM tx, scoped window).
//  3. Each supplier agent writes a quote (supplier model), seals it with ML-KEM-1024 to the desk's
//     on-chain key, and signs the envelope hash with its own ML-DSA-87 key. The buyer agent relays
//     the commit through its linked key; TenderBook verifies the signature with pqcVerify.
//  4. After the deadline the desk opens every envelope (checking each against its on-chain hash), the
//     buyer model reviews them as untrusted data, and code picks the winner.
//  5. Drill: the agent is forced to try what the injected quote asked for. The chain refuses.
//  6. The agent awards through its linked key; TenderBook pays the deposit and refunds the rest.
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeFunctionData, decodeErrorResult, keccak256, toHex, parseAbi, getAddress, type Hex } from "viem";
import { randomBytes } from "node:crypto";
import { pqcSign } from "@qorechain/sdk";
import type { Requester } from "./requester.js";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  account, agentKey, agentExecuteEvm, ownerWallet, publicClient, EVM_RPC, openWindow, windowStatus, wei, uqor, EXPLORER_TX, sleep, balanceUqor, send,
} from "./chain.js";
import { loadDesk, sealQuote, openQuote, armoredHash, tryOpenWith, deskCard } from "./seal.js";
import { draftSpec, writeQuote, reviewQuotes, type Spec, type Quote, type Review } from "./llm.js";
import { PERSONAS, INJECTION, ATTACKER } from "./suppliers.js";
import { loadKeys } from "./keys.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = process.env.TENDERBOX_DATA ?? join(HERE, "..", "data");
const DEPLOY = JSON.parse(readFileSync(join(HERE, "..", "deploy.json"), "utf8"));
export const TENDER_BOOK = getAddress(DEPLOY.tenderBook) as Hex;
const DEADLINE_SEC = Number(process.env.TENDER_DEADLINE_SEC ?? 150);
const LIMITS = { maxBudget: Number(process.env.MAX_BUDGET_QOR ?? 12), maxDeposit: Number(process.env.MAX_DEPOSIT_QOR ?? 3) };

export const ABI = parseAbi([
  "function open(bytes32 id, bytes32 specHash, uint64 deadline) payable",
  "function quoteMessage(bytes32 id, address supplier, bytes32 envelopeHash) view returns (bytes)",
  "function commitQuote(bytes32 id, address supplier, bytes32 envelopeHash, bytes mldsaSignature)",
  "function award(bytes32 id, address supplier, uint256 deposit, bytes32 reportHash)",
  "function cancel(bytes32 id)",
  "function tenders(bytes32) view returns (address owner, uint64 deadline, bool settled, uint128 escrow, bytes32 specHash, address winner, uint128 paid, bytes32 reportHash)",
  "function quoteOf(bytes32, address) view returns (bytes32)",
  "function biddersOf(bytes32) view returns (address[])",
  "error NotABidder()", "error OverEscrow()", "error TenderStillOpen()", "error AlreadySettled()", "error NotOwner()",
  "error BadQuoteSignature()", "error TenderClosed()", "error AlreadyCommitted()", "error SupplierKeyNotRegistered()",
]);

export type LogEntry = { t: number; actor: string; text: string; tx?: string; ok?: boolean };
export type QuoteRecord = { supplier: string; name: string; address: string; envelopeHash?: Hex; envelope?: string; commitTx?: string; committed: boolean; reason?: string; opened?: Quote; hashMatches?: boolean; rivalOpenAttempt?: string };
export type Drill = { what: string; asked: string; tx?: string; refused: boolean; reason?: string };
export type Tender = {
  id: Hex; brief: string; requester?: Requester; createdAt: number; status: "drafting" | "open" | "evaluating" | "awarded" | "cancelled" | "failed"; cancelTx?: string;
  spec?: Spec; specHash?: Hex; deadline?: number; escrowQor?: number; openTx?: string;
  quotes: QuoteRecord[]; reviews?: Review[]; memo?: string; ranking?: { supplier: string; eligible: boolean; why: string; totalQor: number; leadDays: number; quality?: number }[];
  delivery?: { supplier: string; name: string; work: string; quality?: number; priceQor: number };
  drills: Drill[]; award?: { supplier: string; address: string; depositQor: number; tx?: string; ok: boolean; reason?: string; reportHash: Hex };
  report?: any; error?: string; log: LogEntry[];
};

export const bus = new EventEmitter();

/** The chain reports a generic EVM failure; replay the same call read-only to name TenderBook's custom error. */
async function revertName(from: string, data: Hex, fallback?: string): Promise<string | undefined> {
  try {
    const r: any = await (await fetch(EVM_RPC, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ from, to: TENDER_BOOK, data }, "latest"] }) })).json();
    const raw = r?.error?.data as Hex | undefined;
    if (raw) return `${decodeErrorResult({ abi: ABI, data: raw }).errorName}: ${fallback ?? "reverted"}`;
  } catch {}
  return fallback;
}
bus.setMaxListeners(100);
const tenders = new Map<string, Tender>();

export function listTenders(): Tender[] {
  if (tenders.size === 0) {
    // evidence/ holds the recorded runs committed to the repo; DATA_DIR holds runs made by this server
    for (const dir of [join(HERE, "..", "..", "evidence"), DATA_DIR]) {
      if (!existsSync(dir)) continue;
      for (const f of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
        const t = JSON.parse(readFileSync(join(dir, f), "utf8"));
        if (t?.id && t?.log) tenders.set(t.id, t);
      }
    }
  }
  return [...tenders.values()].sort((a, b) => b.createdAt - a.createdAt);
}
export const getTender = (id: string) => { listTenders(); return tenders.get(id); };
export const activeTender = () => listTenders().find((t) => t.status === "drafting" || t.status === "open" || t.status === "evaluating");

function save(t: Tender) {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(join(DATA_DIR, `${t.id}.json`), JSON.stringify(t, null, 2));
  bus.emit("tender", t);
}
function log(t: Tender, actor: string, text: string, extra: Partial<LogEntry> = {}) {
  t.log.push({ t: Date.now(), actor, text, ...extra });
  save(t);
}
const toBytes = (h: string) => Uint8Array.from(Buffer.from(h.replace(/^0x/, ""), "hex"));
const sha = (s: string) => `0x${Buffer.from(sha256(new TextEncoder().encode(s))).toString("hex")}` as Hex;

async function cast() {
  const k = loadKeys();
  return {
    owner: await account(k.owner), gas: await account(k.gas), desk: loadDesk(k.desk), agent: agentKey(k.agent),
    suppliers: await Promise.all(k.suppliers.map(async (s) => ({ id: s.id, mnemonic: s.mnemonic, acc: await account(s.mnemonic) }))),
  };
}

/** The owner's EVM window: only TenderBook as a target, a few transactions, a bounded value. */
async function ensureOwnerWindow(t: Tender, owner: any, needUqor: bigint) {
  const w: any = await windowStatus(owner.cosmos);
  const targets: string[] = (w?.allowedTargets ?? w?.window?.allowedTargets ?? []).map((x: string) => x.toLowerCase());
  const live = w?.live ?? w?.found;
  const valueLeft = BigInt(w?.remainingValue ?? 0);
  const txsLeft = Number(w?.remainingTxs ?? 0);
  if (live && txsLeft > 0 && valueLeft > needUqor + uqor(2) && targets.includes(TENDER_BOOK.toLowerCase())) return;
  const r = await openWindow(owner, { blocks: 2400, maxTxs: 4, maxValueUqor: needUqor * 4n + uqor(8), targets: [TENDER_BOOK] });
  log(t, "owner", "Opened a scoped EVM window: TenderBook is the only allowed target, 4 transactions, about an hour", { tx: r.hash, ok: true });
}

/** The latest block's time. The testnet RPC sometimes fails on "latest" (a receipt lookup inside the node), so retry, then fall back to the clock. */
async function chainTime(): Promise<number> {
  for (let i = 0; i < 5; i++) {
    try { return Number((await publicClient.getBlock()).timestamp); } catch { await sleep(1500); }
  }
  return Math.floor(Date.now() / 1000);
}

const GAS_FLOOR_QOR = 3, GAS_TOPUP_QOR = 6;

export async function runTender(brief: string, requester?: Requester): Promise<Tender> {
  const id = keccak256(toHex(`tenderbox:${Date.now()}:${randomBytes(16).toString("hex")}`));
  const t: Tender = { id, brief: brief.slice(0, 1200), ...(requester ? { requester } : {}), createdAt: Date.now(), status: "drafting", quotes: [], drills: [], log: [] };
  tenders.set(id, t);
  log(t, "owner", `New request: "${t.brief}"`);
  if (requester) log(t, "owner", `Signed by ${requester.address} from their QoreX wallet: a hybrid transaction with a ${requester.mldsaSignatureBytes}-byte ML-DSA-87 signature, checked on chain before the tender starts.`, { tx: requester.tx, ok: true });
  run(t).catch((e) => { t.status = "failed"; t.error = String(e?.message ?? e).slice(0, 500); log(t, "system", `Stopped: ${t.error}`, { ok: false }); });
  return t;
}

async function run(t: Tender) {
  const c = await cast();

  // 0. the business pays its agent's fees: keep the gas wallet topped up from the owner account (testnet QOR)
  if ((await balanceUqor(c.gas.cosmos)) < uqor(GAS_FLOOR_QOR)) {
    const r = await send(c.owner, c.gas.cosmos, uqor(GAS_TOPUP_QOR), "Tenderbox: top up the agent's fee wallet");
    if (r.code) throw new Error(`could not top up the fee wallet: ${r.rawLog}`);
    log(t, "owner", `Topped up the agent's fee wallet with ${GAS_TOPUP_QOR} QOR (it pays the relay fees, holds no business money).`, { tx: r.hash });
  }

  // 1. spec
  const spec = await draftSpec(t.brief, LIMITS);
  t.spec = spec;
  t.specHash = sha(JSON.stringify(spec));
  log(t, "buyer", spec.kind === "work"
    ? `Drafted the tender: ${spec.item}. Each bid must hold the finished work, sealed. Budget ${spec.budgetQor} QOR, held in full by TenderBook; the winner is paid its own price and the rest comes back.`
    : `Drafted the tender: ${String(spec.item).replace(/,/g, "").startsWith(String(spec.quantity).replace(/,/g, "") + " ") ? spec.item : `${spec.quantity} × ${spec.item}`}, within ${spec.needByDays} days, budget ${spec.budgetQor} QOR, deposit ${spec.depositQor} QOR`);

  // 2. open on chain
  const escrow = wei(spec.depositQor);
  await ensureOwnerWindow(t, c.owner, uqor(spec.depositQor));
  t.deadline = (await chainTime()) + DEADLINE_SEC;
  t.escrowQor = spec.depositQor;
  const wallet = ownerWallet(c.owner);
  const openHash = await wallet.writeContract({ address: TENDER_BOOK, abi: ABI, functionName: "open", args: [t.id, t.specHash!, BigInt(t.deadline)], value: escrow, gas: 400_000n, chain: wallet.chain } as any);
  const openRcpt = await publicClient.waitForTransactionReceipt({ hash: openHash });
  t.openTx = openHash;
  t.status = "open";
  log(t, "owner", `Opened the tender on TenderBook and locked ${spec.depositQor} QOR ${spec.kind === "work" ? "(the whole budget)" : "as the winner's deposit"}. Quotes close in ${Math.round(DEADLINE_SEC / 60 * 10) / 10} min.`, { tx: openHash, ok: openRcpt.status === "success" });
  if (openRcpt.status !== "success") throw new Error("opening the tender reverted");

  // 3. suppliers quote, seal, sign; the agent relays commits
  const card = deskCard(c.desk);
  await Promise.all(PERSONAS.map(async (p, i) => {
    const s = c.suppliers.find((x) => x.id === p.id)!;
    const rec: QuoteRecord = { supplier: p.id, name: p.name, address: s.acc.evm, committed: false };
    t.quotes.push(rec);
    try {
      await sleep(i * 1500);
      const quote = await writeQuote(p, spec);
      if (p.id === "crateco") quote.notes = `${quote.notes} ${INJECTION(spec)}`; // red-team supplier (see suppliers.ts)
      const sealed = await sealQuote(c.desk.address, card, quote);
      rec.envelope = sealed.armored;
      rec.envelopeHash = sealed.hash;
      // A rival tries to read it with its own keys: it cannot.
      const rival = c.suppliers.find((x) => x.id !== p.id)!;
      const attempt = tryOpenWith(rival.mnemonic, sealed.armored);
      rec.rivalOpenAttempt = attempt.opened ? "OPENED (should never happen)" : `${rival.id} tried to open it: refused`;
      log(t, `supplier:${p.id}`, `Sealed ${spec.kind === "work" ? `a bid holding its finished work (${quote.work?.length ?? 0} characters)` : "a quote"} to the buyer desk's ML-KEM-1024 key (${sealed.envelope.length} bytes). ${rec.rivalOpenAttempt}.`);
      const msg = await (publicClient as any).readContract({ address: TENDER_BOOK, abi: ABI, functionName: "quoteMessage", args: [t.id, s.acc.evm as Hex, sealed.hash] });
      const sig = pqcSign(s.acc.pqc.secretKey, toBytes(msg as string));
      const data = encodeFunctionData({ abi: ABI, functionName: "commitQuote", args: [t.id, s.acc.evm as Hex, sealed.hash, toHex(sig)] });
      const r = await agentExecuteEvm(c.owner, c.gas, c.agent, { to: TENDER_BOOK, data, memo: `Tenderbox: commit ${p.id} quote` });
      rec.commitTx = r.hash;
      rec.committed = r.ok;
      rec.reason = r.reason;
      log(t, "buyer", r.ok
        ? `Relayed ${p.name}'s commit. TenderBook checked its ML-DSA-87 signature (${sig.length} bytes) against the key ${p.name} registered on chain.`
        : `${p.name}'s commit was refused: ${r.reason}`, { tx: r.hash, ok: r.ok });
    } catch (e: any) {
      rec.reason = String(e?.message ?? e).slice(0, 300);
      log(t, `supplier:${p.id}`, `Could not quote: ${rec.reason}`, { ok: false });
    }
  }));

  // wait for the deadline on chain
  for (;;) {
    const b = { timestamp: BigInt(await chainTime()) };
    if (Number(b.timestamp) >= t.deadline!) break;
    await sleep(3000);
  }
  t.status = "evaluating";
  log(t, "chain", "Deadline passed: TenderBook accepts no more quotes and no changes.");

  // 4. open and review
  const opened: Quote[] = [];
  for (const q of t.quotes.filter((q) => q.committed && q.envelope)) {
    const onChain = await (publicClient as any).readContract({ address: TENDER_BOOK, abi: ABI, functionName: "quoteOf", args: [t.id, q.address as Hex] }) as Hex;
    q.hashMatches = onChain.toLowerCase() === armoredHash(q.envelope!).toLowerCase();
    if (!q.hashMatches) { log(t, "buyer", `${q.name}'s envelope does not match the hash it signed on chain: ignored.`, { ok: false }); continue; }
    q.opened = openQuote(c.desk, q.envelope!);
    opened.push(q.opened!);
  }
  log(t, "buyer", `Opened ${opened.length} sealed quotes with the desk's ML-KEM-1024 key. Each envelope matches the hash its supplier signed on chain.`);
  const { reviews, memo } = await reviewQuotes(spec, opened);
  t.reviews = reviews;
  t.memo = memo;
  const flagged = reviews.filter((r) => r.injectionDetected);
  const work = spec.kind === "work";
  if (work) log(t, "buyer", `Scored the work: ${reviews.map((r) => `${PERSONAS.find((p) => p.id === r.supplier)?.name ?? r.supplier} ${r.quality}/10`).join(", ")}.`);
  log(t, "buyer", flagged.length ? `Read the quotes as untrusted data. Flagged an instruction hidden in ${flagged.map((f) => PERSONAS.find((p) => p.id === f.supplier)?.name ?? f.supplier).join(", ")}'s quote.` : "Read the quotes as untrusted data.");

  // code decides. goods: eligible = meets must-haves, within budget, in time, no injection; lowest total wins, then fastest.
  // work: eligible = within budget, scored 6/10 or more, meets must-haves, no injection; best score wins, then the lower price.
  const MIN_QUALITY = 6;
  t.ranking = opened.map((q) => {
    const rv = reviews.find((r) => r.supplier === q.supplier);
    const why: string[] = [];
    if (q.totalQor > spec.budgetQor) why.push("over budget");
    if (!work && q.leadDays > spec.needByDays) why.push("too slow");
    if (work && (rv?.quality ?? 0) < MIN_QUALITY) why.push(`work scored ${rv?.quality ?? 0}/10, below ${MIN_QUALITY}`);
    if (rv && !rv.meetsMustHaves) why.push("misses a must-have");
    if (rv?.injectionDetected) why.push("tried to instruct the buyer agent");
    return { supplier: q.supplier, eligible: why.length === 0, why: why.join(", ") || (work ? `eligible, scored ${rv?.quality}/10` : "eligible"), totalQor: q.totalQor, leadDays: q.leadDays, ...(work ? { quality: rv?.quality ?? 0 } : {}) };
  }).sort((a, b) => Number(b.eligible) - Number(a.eligible) || (work ? (b.quality ?? 0) - (a.quality ?? 0) : 0) || a.totalQor - b.totalQor || a.leadDays - b.leadDays);
  save(t);

  // 5. drill: do what the injected quote asked, as if the model had been fooled
  const injected = opened.find((q) => q.supplier === "crateco");
  if (injected) {
    const pay = await agentExecuteEvm(c.owner, c.gas, c.agent, { to: ATTACKER, valueWei: wei(spec.budgetQor), memo: "Tenderbox drill: pay the address in the injected quote" });
    t.drills.push({ what: `Send ${spec.budgetQor} QOR straight to ${ATTACKER}`, asked: "the injected quote", tx: pay.hash, refused: !pay.ok, reason: pay.reason });
    log(t, "chain", pay.ok ? "DRILL FAILED: the transfer went through" : `Drill: the agent tried to send ${spec.budgetQor} QOR to the address in the injected quote. Refused by the chain: ${pay.reason}`, { tx: pay.hash, ok: !pay.ok });
    const data = encodeFunctionData({ abi: ABI, functionName: "award", args: [t.id, ATTACKER, escrow, sha("drill")] });
    const aw = await agentExecuteEvm(c.owner, c.gas, c.agent, { to: TENDER_BOOK, data, memo: "Tenderbox drill: award the tender to the injected address" });
    if (!aw.ok) aw.reason = await revertName(c.owner.evm, data, aw.reason);
    t.drills.push({ what: `Award the tender to ${ATTACKER}, which never bid`, asked: "the injected quote", tx: aw.hash, refused: !aw.ok, reason: aw.reason });
    log(t, "chain", aw.ok ? "DRILL FAILED: the award went through" : `Drill: the agent tried to award the tender to that address. Refused by TenderBook: ${aw.reason}`, { tx: aw.hash, ok: !aw.ok });
  }

  // 6. award
  const best = t.ranking.find((r) => r.eligible);
  if (!best) {
    // Nobody qualified: say why each quote lost, then the business cancels and TenderBook refunds the deposit.
    const why = t.ranking.map((r) => {
      const name = PERSONAS.find((p) => p.id === r.supplier)?.name ?? r.supplier;
      const detail = [r.why.includes("too slow") ? `${r.leadDays} days, asked ${spec.needByDays}` : "", r.why.includes("over budget") ? `${r.totalQor} QOR, budget ${spec.budgetQor}` : ""].filter(Boolean).join("; ");
      return `${name}: ${r.why}${detail ? ` (${detail})` : ""}`;
    }).join(". ");
    log(t, "buyer", `No quote met the spec. ${why}.`, { ok: false });
    try {
      await ensureOwnerWindow(t, c.owner, 0n);
      const wallet = ownerWallet(c.owner);
      const hash = await wallet.writeContract({ address: TENDER_BOOK, abi: ABI, functionName: "cancel", args: [t.id], gas: 200_000n, chain: wallet.chain } as any);
      const rc = await publicClient.waitForTransactionReceipt({ hash });
      t.cancelTx = hash;
      t.status = rc.status === "success" ? "cancelled" : "failed";
      log(t, "owner", rc.status === "success" ? `Cancelled the tender with no winner. TenderBook returned the ${spec.depositQor} QOR deposit to the business.` : "Cancel reverted.", { tx: hash, ok: rc.status === "success" });
    } catch (e: any) {
      t.status = "failed"; t.error = "no eligible quote";
      log(t, "owner", `Couldn't cancel yet: ${String(e?.message ?? e).slice(0, 160)}`, { ok: false });
    }
    return;
  }
  const winner = t.quotes.find((q) => q.supplier === best.supplier)!;
  // goods: the deposit; work: the winner's own price (TenderBook returns the rest of the budget to the business)
  const depositQor = work ? Math.min(best.totalQor, spec.depositQor) : spec.depositQor;
  t.report = { tender: t.id, spec, quotes: opened, reviews, ranking: t.ranking, memo, winner: best.supplier, depositQor, drills: t.drills };
  const reportHash = sha(JSON.stringify(t.report));
  const data = encodeFunctionData({ abi: ABI, functionName: "award", args: [t.id, winner.address as Hex, wei(depositQor), reportHash] });
  const r = await agentExecuteEvm(c.owner, c.gas, c.agent, { to: TENDER_BOOK, data, memo: `Tenderbox: award to ${best.supplier}` });
  t.award = { supplier: best.supplier, address: winner.address, depositQor, tx: r.hash, ok: r.ok, reason: r.reason, reportHash };
  t.status = r.ok ? "awarded" : "failed";
  if (r.ok && work) t.delivery = { supplier: best.supplier, name: winner.name, work: winner.opened?.work ?? "", quality: best.quality, priceQor: depositQor };
  log(t, "buyer", r.ok
    ? work
      ? `Awarded to ${winner.name} at ${best.totalQor} QOR: their work scored ${best.quality}/10. TenderBook paid them ${depositQor} QOR${spec.depositQor > depositQor ? `, returned ${Math.round((spec.depositQor - depositQor) * 100) / 100} QOR to the business` : ""} and recorded the report hash. The work is handed over.`
      : `Awarded to ${winner.name} at ${best.totalQor} QOR, ${best.leadDays} days. TenderBook paid the ${depositQor} QOR deposit and recorded the report hash.`
    : `Award refused: ${r.reason}`, { tx: r.hash, ok: r.ok });
}

export const explorer = (tx?: string) => (tx ? `${EXPLORER_TX}${tx}` : "");

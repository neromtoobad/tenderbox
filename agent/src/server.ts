// server.ts: the Tenderbox office. Serves the web page, runs tenders, streams progress.
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { streamSSE } from "hono/streaming";
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "@noble/hashes/sha2.js";
import { account, agentKey, agentRules, balanceUqor, REST } from "./chain.js";
import { loadDesk } from "./seal.js";
import { loadKeys } from "./keys.js";
import { availableModels, BUYER_MODEL, SUPPLIER_MODEL } from "./llm.js";
import { PERSONAS, ATTACKER } from "./suppliers.js";
import { verifyBriefTx } from "./requester.js";
import { runTender, listTenders, getTender, activeTender, bus, TENDER_BOOK, type Tender } from "./tender.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = join(HERE, "..", "..", "web");
const DAILY_LIMIT = Number(process.env.DAILY_TENDERS ?? 12);
const bigintSafe = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
const j = (c: any, body: unknown, status = 200) => c.body(JSON.stringify(body, bigintSafe), status, { "content-type": "application/json" });

const keys = loadKeys();
const owner = await account(keys.owner);
const gas = await account(keys.gas);
const desk = loadDesk(keys.desk);
const agent = agentKey(keys.agent);
const suppliers = await Promise.all(keys.suppliers.map(async (s) => ({ id: s.id, acc: await account(s.mnemonic) })));

/** What a page needs: no envelopes, no secrets. */
const summary = (t: Tender) => ({ ...t, quotes: t.quotes.map(({ envelope, ...q }) => ({ ...q, sealedBytes: envelope?.length ?? 0 })) });

let rulesCache: { at: number; value: any } = { at: 0, value: null };
async function chainState() {
  if (Date.now() - rulesCache.at < 15_000 && rulesCache.value) return rulesCache.value;
  const [rules, ownerBal, gasBal] = await Promise.all([
    agentRules(owner, agent).catch((e) => ({ error: String(e?.message ?? e) })),
    balanceUqor(owner.cosmos), balanceUqor(gas.cosmos),
  ]);
  rulesCache = { at: Date.now(), value: { rules, ownerBalanceQor: Number(ownerBal) / 1e6, gasBalanceQor: Number(gasBal) / 1e6 } };
  return rulesCache.value;
}

const app = new Hono();

app.get("/api/state", async (c) => {
  const deploy = JSON.parse(readFileSync(join(HERE, "..", "deploy.json"), "utf8"));
  return j(c, {
    network: { chainId: "qorechain-diana", evmChainId: 9800, rest: REST },
    tenderBook: TENDER_BOOK,
    deploy,
    owner: { cosmos: owner.cosmos, evm: owner.evm },
    gas: { cosmos: gas.cosmos },
    desk: { address: desk.address },
    agent: { pubkey: Buffer.from(agent.pk).toString("hex") },
    attacker: ATTACKER,
    suppliers: PERSONAS.map((p) => ({ ...p, ...(() => { const s = suppliers.find((x) => x.id === p.id)!; return { cosmos: s.acc.cosmos, evm: s.acc.evm }; })() })),
    chain: await chainState(),
    tenders: listTenders().map(summary),
    busy: Boolean(activeTender()),
  });
});

app.get("/api/tenders/:id", (c) => {
  const t = getTender(c.req.param("id"));
  return t ? j(c, t) : j(c, { error: "not found" }, 404);
});

/** The evaluation report whose sha256 TenderBook stored at award. */
app.get("/api/tenders/:id/report", (c) => {
  const t = getTender(c.req.param("id"));
  if (!t?.report) return j(c, { error: "no report" }, 404);
  const body = JSON.stringify(t.report);
  return c.body(body, 200, { "content-type": "application/json", "x-sha256": Buffer.from(sha256(new TextEncoder().encode(body))).toString("hex") });
});

app.post("/api/tenders", async (c) => {
  const { brief, requestTx } = await c.req.json().catch(() => ({}));
  if (typeof brief !== "string" || brief.trim().length < 12) return j(c, { error: "Describe what the business needs: a piece of work or supplies." }, 400);
  if (activeTender()) return j(c, { error: "A tender is running. Watch it, then start yours." }, 409);
  // Optional: the visitor signed the request with their own QoreX wallet (a hybrid ML-DSA-87 tx).
  let requester;
  if (requestTx) {
    try { requester = await verifyBriefTx(String(requestTx), brief.trim(), owner.cosmos, (tx) => listTenders().some((t) => t.requester?.tx === tx)); }
    catch (e: any) { return j(c, { error: e.message }, 400); }
  }
  const today = new Date().toISOString().slice(0, 10);
  const todays = listTenders().filter((t) => new Date(t.createdAt).toISOString().slice(0, 10) === today).length;
  // Signed requests get their own allowance on top of the anonymous one.
  if (todays >= (requester ? DAILY_LIMIT * 2 : DAILY_LIMIT)) {
    return j(c, { error: requester ? "Today's testnet budget for new tenders is used up, signed ones included." : "Today's testnet budget for new tenders is used up. Sign the request with QoreX to use the signed allowance, or read any past tender below." }, 429);
  }
  const t = await runTender(brief.trim(), requester);
  return j(c, summary(t), 201);
});

app.get("/api/events", (c) => streamSSE(c, async (stream) => {
  const on = (t: Tender) => { stream.writeSSE({ event: "tender", data: JSON.stringify(summary(t), bigintSafe) }).catch(() => {}); };
  bus.on("tender", on);
  stream.onAbort(() => { bus.off("tender", on); });
  while (!stream.aborted) { await stream.writeSSE({ event: "ping", data: String(Date.now()) }); await stream.sleep(20_000); }
}));

app.get("/desk-card.json", (c) => c.body(readFileSync(join(HERE, "..", "desk-card.json"), "utf8"), 200, { "content-type": "application/json" }));

const page = (name: string, type: string) => (c: any) => {
  const f = join(WEB, name);
  return existsSync(f) ? c.body(readFileSync(f), 200, { "content-type": type }) : c.text("not found", 404);
};
app.get("/", page("index.html", "text/html; charset=utf-8"));
app.get("/proof", page("index.html", "text/html; charset=utf-8"));
app.get("/t/:id", page("index.html", "text/html; charset=utf-8"));
app.get("/notice/:id", page("notice.html", "text/html; charset=utf-8"));
app.get("/app.js", page("app.js", "text/javascript; charset=utf-8"));
app.get("/style.css", page("style.css", "text/css; charset=utf-8"));
app.get("/favicon.svg", page("favicon.svg", "image/svg+xml"));
app.get("/cover.png", page("cover.png", "image/png"));
app.get("/stage.js", page("stage.js", "text/javascript; charset=utf-8"));
app.get("/stage.webp", (c) => page("stage.webp", "image/webp")(c));
app.get("/cast/:file", (c) => {
  const f = c.req.param("file");
  if (!/^[a-z]+(-head)?\.webp$/.test(f)) return c.text("not found", 404);
  return page(`cast/${f}`, "image/webp")(c);
});

const port = Number(process.env.PORT ?? 8787);
serve({ fetch: app.fetch, port });
console.log(`Tenderbox office on http://localhost:${port}  (TenderBook ${TENDER_BOOK})`);
availableModels().then((m) => console.log(`Meta models for this key here: ${m.join(", ")} (buyer ${BUYER_MODEL}, suppliers ${SUPPLIER_MODEL})`));

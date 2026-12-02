// app.js: the Tenderbox page. Live state from /api/state and /api/events; the stage acts out each tender's real log.
import { Stage, CAST, BY_SUPPLIER, play, classify, txChip } from "/stage.js";
const qtyItem = (s) => (String(s.item).replace(/,/g, "").startsWith(String(s.quantity).replace(/,/g, "") + " ") ? s.item : `${s.quantity} × ${s.item}`);

const $ = (s) => document.querySelector(s);
const EXPLORER = "https://explore.qore.network";
const addrUrl = (a) => `${EXPLORER}/address/${a}`;
const short = (s, n = 6) => (s && s.length > 2 * n + 2 ? `${s.slice(0, n + 2)}…${s.slice(-n)}` : s ?? "");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const ACTIVE = ["drafting", "open", "evaluating"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const head = (id) => `/cast/${id}-head.webp`;
const who = (actor) => {
  if (actor === "owner") return ["ada", "for the business"];
  if (actor === "buyer") return ["ada", "buyer agent"];
  if (actor === "chain" || actor === "system") return ["quill", "QoreChain"];
  const id = BY_SUPPLIER[actor.replace("supplier:", "")] ?? "quill";
  return [id, CAST[id].role];
};

let state = null;
const stage = new Stage($("#stage"));
const director = { gen: 0, tender: null, mode: null, played: 0, view: null };

// ---------- static sections
const BLURB = {
  ada: "Drafts the tender, reads every bid, scores the work, awards. Her key can call two TenderBook functions and move 1 uqor.",
  nora: "Seals and signs a bid: a quote, or the finished work. Mid price, steady.",
  karl: "Seals and signs a bid. Cheapest, cuts corners.",
  priya: "Seals and signs a bid. Premium, priciest.",
  cole: "Cheap bid, with an order to pay his own account hidden inside.",
  quill: "Checks every signature and every limit. Can't be talked round.",
};
function renderCast() {
  $("#cast-cards").innerHTML = Object.entries(CAST).map(([id, c]) => `<div class="c ${id === "quill" ? "chain" : id === "cole" ? "red" : ""}">
    <div class="pic"><i style="background-image:url(/cast/${id}.webp)" role="img" aria-label="${esc(c.name)}"></i></div>
    <div class="body"><b>${c.name}</b><span class="r">${esc(c.role)}</span><span class="m">${esc(c.model)}</span><span class="d">${BLURB[id]}</span></div></div>`).join("");
}

// Totals for the dark band, counted from the recorded tenders (nothing typed in by hand).
function renderStats() {
  const ts = state?.tenders ?? [];
  const onChain = ts.filter((t) => t.openTx).length;
  const sealed = ts.reduce((n, t) => n + (t.quotes ?? []).filter((q) => q.committed).length, 0);
  const refused = ts.reduce((n, t) => n + (t.drills ?? []).filter((d) => d.refused).length, 0);
  const paid = ts.reduce((n, t) => n + (t.award?.ok ? Number(t.award.depositQor) || 0 : 0), 0);
  const fmt = (x) => (Number.isInteger(x) ? String(x) : x.toFixed(1));
  $("#stats").innerHTML = [
    [onChain, "tenders opened on QoreChain"],
    [sealed, "bids sealed and signature-checked on chain"],
    [refused, "payment tricks refused by the chain"],
    [fmt(paid), "QOR paid to winning suppliers by TenderBook"],
  ].map(([v, l]) => `<div class="stat"><b>${v}</b><span>${l}</span></div>`).join("");
}

function renderRules() {
  const r = state.chain?.rules;
  const a = r?.authenticator;
  const rule = (r?.rules ?? []).find((x) => x.id === "tenderbox-buyer") ?? r?.rules?.[0];
  if (!a || !rule) { $("#rules-body").innerHTML = `<p class="muted">${esc(r?.error ?? "Agent not linked yet.")}</p>`; return; }
  const calls = (rule.allowedEvmCalls ?? []).map((c) => {
    const [to, sel] = c.split("/");
    const name = sel === state.deploy?.selectors?.award ? "award" : sel === state.deploy?.selectors?.commitQuote ? "commitQuote" : sel;
    return `<code>TenderBook.${name}</code> <span class="muted">${short(to, 4)}/${sel}</span>`;
  }).join("<br>");
  $("#rules-body").innerHTML = `<dl class="kv">
    <dt>Ada's key</dt><dd>ed25519 <code>${short(state.agent.pubkey, 8)}</code>, linked to the business account <a href="${addrUrl(state.owner.cosmos)}" target="_blank">${short(state.owner.cosmos)}</a> ${txChip(state.deploy?.agentLinkTx, "link")}</dd>
    <dt>Status</dt><dd>${a.revoked ? "REVOKED" : "active"} · permission <code>${(a.permissions ?? []).join(", ")}</code> · expires ${new Date(Number(a.expiryUnix) * 1000).toUTCString().slice(5, 22)} UTC</dd>
    <dt>The only calls she can make</dt><dd>${calls || "none"}</dd>
    <dt>Most she can move per call</dt><dd>${Number(rule.perTxLimit) / 1e6} QOR (${rule.perTxLimit} uqor) of the business's own money</dd>
    <dt>Most she can move per day</dt><dd>${Number(rule.dailyLimit) / 1e6} QOR</dd>
    <dt>Calls made so far</dt><dd>${r.executions}</dd>
  </dl><p class="muted">The winner's deposit isn't Ada's to move. It sits in TenderBook from the moment the tender opens, and TenderBook pays it only to a supplier with a signed quote on chain.</p>`;
}

function renderProof() {
  const d = state.deploy ?? {};
  $("#proof-body").innerHTML = `<dl class="kv">
    <dt>TenderBook contract</dt><dd><a href="${addrUrl(state.tenderBook)}" target="_blank">${state.tenderBook}</a> ${txChip(d.deployTx, "deploy")}</dd>
    <dt>Business account</dt><dd><a href="${addrUrl(state.owner.cosmos)}" target="_blank">${state.owner.cosmos}</a> · ${state.owner.evm}</dd>
    <dt>Ada's desk (ML-KEM-1024 key)</dt><dd><a href="${addrUrl(state.desk.address)}" target="_blank">${state.desk.address}</a> · <a href="${state.network.rest}/qorechain/pqc/v1/kem/${state.desk.address}" target="_blank">key on chain</a> · <a href="/desk-card.json" target="_blank">recipient card</a></dd>
    <dt>Fee wallet (relays Ada's calls)</dt><dd><a href="${addrUrl(state.gas.cosmos)}" target="_blank">${state.gas.cosmos}</a></dd>
    ${state.suppliers.map((s) => `<dt>${esc(CAST[BY_SUPPLIER[s.id]]?.name)} · ${esc(s.name)}</dt><dd><a href="${addrUrl(s.cosmos)}" target="_blank">${s.cosmos}</a> · ${s.evm}</dd>`).join("")}
    <dt>Cole's "settlement account"</dt><dd>${state.attacker} (never bid)</dd>
  </dl>`;
}

// Why each early run stopped, and what changed after it. Kept in code so the record stays honest.
const EVM_TX = "https://explore.qore.network/tx/";
const STOPPED = {
  "0xdc08f992": `Stopped: the suppliers were set up as packaging firms with fixed 5–20 day delivery, so none could sell coffee in 3 days. Fixed: suppliers now quote for whatever is asked, with delivery scaled to the deadline (the same request then awarded in evidence/tender-5), and a tender with no winner is cancelled automatically. Escrow refunded: <a class="tx" href="${EVM_TX}0x52d8e07fffa16093ff18094b6674bbf6b47562160b90f7e02d12a0dbeb898637" target="_blank" rel="noopener">cancel tx</a>.`,
  "0x9706d40a": "Stopped: the testnet RPC didn't return the latest block. Fixed: the agent now retries, then uses the clock.",
  "0x1bac6e99": "Stopped: the model API refused calls from the server's US region. Fixed: the server moved to Singapore.",
  "0x1f5078eb": "Stopped: the first model key ran out of credit. Fixed: the agents now run on Meta Muse Spark.",
  "0xc11cf3ed": `Stopped: the agent's fee wallet ran out of gas before the award (the chain still refused both attacks). Fixed: the owner now tops it up. Escrow refunded: <a class="tx" href="${EVM_TX}0x0eadff3795fbf65302ad8bb7c0be7e3ca7c71e8d275217ffb230c02194fb656f" target="_blank" rel="noopener">cancel tx</a>.`,
};
function renderHistory() {
  $("#history").innerHTML = state.tenders.map((t) => {
    const why = t.status === "failed" ? STOPPED[t.id.slice(0, 10)] : null;
    return `<div class="row"><a href="/t/${t.id}" data-id="${t.id}"><span>${t.spec?.kind === "work" ? `<span class="kind">Work</span>` : ""}${esc(t.spec ? (t.spec.kind === "work" ? t.spec.item : qtyItem(t.spec)) : t.brief)}</span><span class="muted">${new Date(t.createdAt).toUTCString().slice(5, 22)} UTC${t.requester ? ` · signed by ${short(t.requester.address)}` : ""} · <span class="pill ${t.status}">${t.status}</span></span></a>${why ? `<p class="why">${why}</p>` : ""}</div>`;
  }).join("") || `<p class="muted">No tenders yet.</p>`;
  for (const a of document.querySelectorAll("#history a[data-id]")) a.onclick = (e) => {
    e.preventDefault();
    const t = state.tenders.find((x) => x.id === a.dataset.id);
    history.pushState({}, "", `/t/${t.id}`);
    direct(t, ACTIVE.includes(t.status) ? "live" : "replay");
    $(".theatre").scrollIntoView({ behavior: "smooth" });
  };
}

// ---------- the boards under the stage follow what the stage has shown so far
function renderBoards(t, v) {
  const ranking = Object.fromEntries((t.ranking ?? []).map((r) => [r.supplier, r]));
  const reviews = Object.fromEntries((t.reviews ?? []).map((r) => [r.supplier, r]));
  $("#bids").innerHTML = (state?.suppliers ?? []).map((s) => {
    const id = BY_SUPPLIER[s.id], c = CAST[id];
    const q = t.quotes.find((x) => x.supplier === s.id);
    const win = v.awarded && t.award?.ok && t.award.supplier === s.id;
    const flagged = v.reviewed && reviews[s.id]?.injectionDetected;
    let val = `<span class="muted">waiting</span>`;
    if (v.reviewed && q?.opened) val = t.spec?.kind === "work"
      ? `${reviews[s.id]?.quality ?? "?"}/10 · ${q.opened.totalQor} QOR<small>${esc(ranking[s.id]?.why ?? "")}</small>`
      : `${q.opened.totalQor} QOR<small>${q.opened.leadDays} days · ${esc(ranking[s.id]?.why ?? "")}</small>`;
    else if (v.committed.has(s.id)) val = `<span class="lock">sealed · signature ✓</span><small>${txChip(q?.commitTx, "commit")}</small>`;
    else if (v.sealed.has(s.id)) val = `<span class="lock">sealed</span><small>ML-KEM-1024</small>`;
    return `<div class="bid ${win ? "win" : ""} ${flagged ? "bad" : ""}"><img src="${head(id)}" alt=""><div class="who"><b>${c.name}${win ? " · won" : ""}</b><span>${esc(c.role)}</span></div><div class="val">${val}</div></div>`;
  }).join("");
  const aw = $("#award");
  if (v.awarded && t.award) {
    aw.hidden = false;
    const work = t.spec?.kind === "work";
    aw.innerHTML = `<b>${t.award.ok ? `Awarded to ${esc(CAST[BY_SUPPLIER[t.award.supplier]]?.role)}` : "Award refused"}</b> · ${t.award.depositQor} QOR ${work ? "paid" : "deposit paid"} by TenderBook ${txChip(t.award.tx)}<br><span class="muted">Report hash on chain <code>${short(t.award.reportHash, 8)}</code> · <a href="/api/tenders/${t.id}/report" target="_blank">read Ada's report</a>${t.award.ok ? ` · <a href="/notice/${t.id}" target="_blank">award notice</a>` : ""}</span>`
      + (work && t.delivery?.work ? `<div class="work"><div class="work-h"><b>The work you bought</b><span class="muted">${esc(t.delivery.name)} · scored ${t.delivery.quality}/10 · ${t.delivery.priceQor} QOR</span><button type="button" class="copy">Copy</button></div><pre>${esc(t.delivery.work)}</pre></div>` : "");
    const copy = aw.querySelector(".copy");
    if (copy) copy.onclick = () => navigator.clipboard.writeText(t.delivery.work).then(() => { copy.textContent = "Copied"; setTimeout(() => (copy.textContent = "Copy"), 1500); });
  } else aw.hidden = true;
}

function addFeed(e, i) {
  const [id, role] = who(e.actor);
  const li = document.createElement("li");
  li.innerHTML = `<img src="${head(id)}" alt=""><div><div class="h">${CAST[id].name}<span>${esc(role)} · ${clock(e.t)}</span></div><div class="${e.ok === false && !/Drill/.test(e.text) ? "bad" : ""}">${esc(e.text)} ${e.tx ? txChip(e.tx) : ""}</div></div>`;
  for (const x of document.querySelectorAll("#feed li.now")) x.classList.remove("now");
  li.classList.add("now");
  $("#feed").appendChild(li);
  $("#feed").scrollTop = $("#feed").scrollHeight;
  $("#steps").textContent = `${i + 1} steps`;
}

// ---------- the director plays a tender's log on the stage, in order, live or as a replay
async function direct(t, mode) {
  const gen = ++director.gen;
  Object.assign(director, { tender: t, mode, played: 0, view: { sealed: new Set(), committed: new Set(), reviewed: false, awarded: false } });
  stage.reset();
  stage.live = mode === "live";
  stage.speed = mode === "live" ? 1 : Number($("#speed").dataset.v || 1);
  $("#feed").innerHTML = "";
  $("#mode").className = `pill ${mode === "live" ? "live" : "replay"}`;
  $("#mode").textContent = mode === "live" ? "Live" : `Replay of a real run · ${new Date(t.createdAt).toUTCString().slice(5, 22)} UTC`;
  $("#t-title").textContent = t.spec ? (t.spec.kind === "work" ? `Work: ${t.spec.item}` : qtyItem(t.spec)) : t.brief;
  renderBoards(t, director.view);
  while (gen === director.gen) {
    const cur = director.tender;
    if (director.played >= cur.log.length) {
      if (!ACTIVE.includes(cur.status)) break;
      await sleep(400); continue;
    }
    const i = director.played++;
    const e = cur.log[i];
    const c = classify(e);
    $("#caption").innerHTML = `<b>${CAST[who(e.actor)[0]].name}</b> · ${esc(e.text)}`;
    addFeed(e, i);
    const v = director.view;
    const scene = play(stage, cur, e).then(() => {
      if (c.k === "sealed") v.sealed.add(c.sup);
      if (c.k === "commit" && c.ok) v.committed.add(c.sup);
      if (c.k === "reviewed") v.reviewed = true;
      if (c.k === "award") v.awarded = true;
      if (gen === director.gen) renderBoards(director.tender, v);
    });
    // sealing and committing overlap, so several suppliers move at once; every other step plays to the end
    if (c.k === "sealed" || c.k === "commit") await sleep(1300 / stage.speed);
    else { await scene; await stage.settle(); await sleep(500 / stage.speed); }
  }
  if (gen !== director.gen) return;
  await stage.settle();
  const done = director.tender;
  $("#caption").innerHTML = done.status === "awarded" ? `<b>Done.</b> Every step in the feed links to its transaction on qorechain-diana.` : `<b>${esc(done.status)}</b> ${esc(done.error ?? "")}`;
  // when nobody is running a tender, keep the house moving: replay this run again after a pause
  if (!state.busy) { await sleep(12000); if (gen === director.gen && !state.busy) direct(done, "replay"); }
}

setInterval(() => { if (stage.box.deadline) stage.drawBox(); }, 1000);

// ---------- wiring
$("#replay").onclick = () => director.tender && direct(director.tender, ACTIVE.includes(director.tender.status) ? "live" : "replay");
$("#speed").onclick = (e) => {
  const v = { 1: 2, 2: 4, 4: 1 }[e.target.dataset.v || 1];
  e.target.dataset.v = v; e.target.textContent = `${v}×`;
  if (director.mode === "replay") stage.speed = v;
};
const note = (text, err = false) => { $("#start-msg").className = err ? "note err" : "note"; $("#start-msg").innerHTML = text; };
async function start(brief, requestTx) {
  $("#go").disabled = true;
  note(requestTx ? "Checking your signed request on chain…" : "Starting…");
  const r = await fetch("/api/tenders", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ brief, ...(requestTx ? { requestTx } : {}) }) });
  const body = await r.json();
  if (!r.ok) { note(esc(body.error), true); $("#go").disabled = state.busy; return; }
  state.busy = true;
  note(`${requestTx ? "Your signed request was accepted. " : ""}Running live. Bids stay sealed until the countdown on the box ends (about 3 minutes in all). For work, the winning piece appears under the stage.`);
  history.pushState({}, "", `/t/${body.id}`);
  direct(body, "live");
  $(".theatre").scrollIntoView({ behavior: "smooth" });
}
$("#start").addEventListener("submit", (e) => { e.preventDefault(); start($("#brief").value.trim()); });

// Sign the request with the visitor's own QoreX wallet: one MsgSend of 1 uqor to the business account,
// with the brief's sha256 in the memo. QoreX adds the hybrid ML-DSA-87 signature and broadcasts it.
const CHAIN_ID = "qorechain-diana";
const pb = (() => {
  const varint = (n) => { const o = []; while (n > 127) { o.push((n & 127) | 128); n >>>= 7; } o.push(n); return o; };
  const field = (no, bytes) => [(no << 3) | 2, ...varint(bytes.length), ...bytes];
  const s = (x) => [...new TextEncoder().encode(x)];
  return { msgSend: (from, to, amount) => [...field(1, s(from)), ...field(2, s(to)), ...field(3, [...field(1, s("uqor")), ...field(2, s(String(amount)))])] };
})();
const sha256hex = async (text) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
$("#qx").addEventListener("click", async () => {
  const brief = $("#brief").value.trim();
  if (brief.length < 12) { note("Describe what the business needs first, then sign it.", true); $("#brief").focus(); return; }
  const q = window.qorex?.native;
  if (!q?.isQoreX) { note(`QoreX wasn't found in this browser. Install the <a href="https://qore.network" target="_blank" rel="noopener">QoreX wallet</a>, or press Run a tender without it.`, true); return; }
  if (!(q.capabilities ?? []).includes("signAndBroadcast")) { note("This QoreX version can't send a transaction for a site yet. Update QoreX, or press Run a tender without it.", true); return; }
  try {
    $("#qx").disabled = true;
    await q.enable(CHAIN_ID);
    const key = await q.getKey(CHAIN_ID);
    note("Approve the request in QoreX: a 1 uqor send to the business, with your request's fingerprint in the memo.");
    const res = await q.signAndBroadcast({
      chainId: CHAIN_ID,
      messages: [{ typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: pb.msgSend(key.bech32Address, state.owner.cosmos, 1) }],
      memo: `tenderbox brief sha256:${await sha256hex(brief)}`,
      gasLimit: 200000,
    });
    if (res.code) throw new Error(`the transaction failed on chain (code ${res.code})`);
    await start(brief, res.txHash);
  } catch (e) {
    note(`QoreX didn't sign it: ${esc(e?.message ?? String(e))}. You can still press Run a tender.`, true);
  } finally { $("#qx").disabled = false; }
});
for (const b of document.querySelectorAll("[data-ex]")) b.onclick = () => { $("#brief").value = b.dataset.ex; $("#brief").focus(); };

const es = new EventSource("/api/events");
es.addEventListener("tender", (ev) => {
  const t = JSON.parse(ev.data);
  if (!state) return;
  const i = state.tenders.findIndex((x) => x.id === t.id);
  if (i >= 0) state.tenders[i] = t; else state.tenders.unshift(t);
  state.busy = ACTIVE.includes(t.status);
  $("#go").disabled = state.busy;
  renderHistory(); renderStats();
  if (director.tender?.id === t.id) director.tender = t;
  else if (ACTIVE.includes(t.status) && director.mode !== "live") direct(t, "live");   // someone started a tender: everyone watches it live
  if (!ACTIVE.includes(t.status)) setTimeout(() => fetch("/api/state").then((r) => r.json()).then((s) => { state = s; renderRules(); }), 4000);
});

(async () => {
  renderCast();
  state = await (await fetch("/api/state")).json();
  renderRules(); renderProof(); renderHistory(); renderStats();
  $("#go").disabled = state.busy;
  const wanted = location.pathname.startsWith("/t/") ? location.pathname.slice(3) : null;
  const live = state.tenders.find((t) => ACTIVE.includes(t.status));
  const pick = (wanted && state.tenders.find((t) => t.id === wanted)) || live || state.tenders.find((t) => t.status === "awarded") || state.tenders[0];
  if (pick) direct(pick, ACTIVE.includes(pick.status) ? "live" : "replay");
})().catch((e) => { $("#caption").textContent = `Could not load: ${e.message}`; });

// Header border once the page scrolls, and a gentle reveal for sections.
addEventListener("scroll", () => document.querySelector(".top").classList.toggle("scrolled", scrollY > 8), { passive: true });
if ("IntersectionObserver" in window) {
  const io = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); } }), { rootMargin: "0px 0px -8% 0px" });
  document.querySelectorAll(".sec, .stats").forEach((el) => { el.classList.add("reveal"); io.observe(el); });
}

// Menu button for narrow screens.
const menuBtn = document.querySelector(".menu-btn"), menu = document.getElementById("menu");
const setMenu = (open) => { menu.classList.toggle("open", open); menuBtn.setAttribute("aria-expanded", String(open)); };
menuBtn?.addEventListener("click", () => setMenu(!menu.classList.contains("open")));
menu?.addEventListener("click", (e) => { if (e.target.closest("a")) setMenu(false); });
addEventListener("keydown", (e) => { if (e.key === "Escape") setMenu(false); });

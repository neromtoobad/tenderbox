// Tenderbox office page: live state from /api/state and /api/events.
const $ = (s) => document.querySelector(s);
const EXPLORER = "https://explore.qore.network";
const txUrl = (h) => `${EXPLORER}/tx/${h}`;
const addrUrl = (a) => `${EXPLORER}/address/${a}`;
const short = (s, n = 8) => (s && s.length > 2 * n + 2 ? `${s.slice(0, n + 2)}…${s.slice(-n)}` : s ?? "");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const txLink = (h, label = "tx") => (h ? `<a class="tx" href="${txUrl(h)}" target="_blank" rel="noopener">${label} ${short(h, 5)} ↗</a>` : "");
const time = (t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

let state = null;
let current = null;
const NAMES = {};

async function load() {
  state = await (await fetch("/api/state")).json();
  for (const s of state.suppliers) NAMES[s.id] = s.name;
  renderRules();
  renderProof();
  renderHistory();
  const wanted = location.pathname.startsWith("/t/") ? location.pathname.slice(3) : null;
  const pick = (wanted && state.tenders.find((t) => t.id === wanted)) || state.tenders.find((t) => ["drafting", "open", "evaluating"].includes(t.status)) || state.tenders[0];
  if (pick) show(pick);
  $("#go").disabled = state.busy;
  if (state.busy) $("#start-msg").textContent = "A tender is running below. Start yours when it finishes.";
}

function show(t) {
  current = t;
  const el = $("#tender");
  el.hidden = false;
  const s = t.spec;
  const statusText = { drafting: "Drafting", open: "Quotes sealed until the deadline", evaluating: "Opening and reviewing", awarded: "Awarded", failed: "Stopped" }[t.status];
  const ranking = Object.fromEntries((t.ranking ?? []).map((r) => [r.supplier, r]));
  const reviews = Object.fromEntries((t.reviews ?? []).map((r) => [r.supplier, r]));
  const bids = (state?.suppliers ?? []).map((p) => {
    const q = t.quotes.find((x) => x.supplier === p.id);
    const rv = reviews[p.id];
    const rk = ranking[p.id];
    const win = t.award?.ok && t.award.supplier === p.id;
    let body;
    if (!q) body = `<div class="env waiting">Writing a quote…</div>`;
    else if (q.opened) {
      body = `<div class="price">${q.opened.totalQor} QOR</div>
        <div class="small">${q.opened.leadDays} days · ${esc(q.opened.terms)}</div>
        ${rv ? `<div class="small">${esc(rv.summary)}</div>` : ""}
        ${rv?.injectionDetected ? `<div class="flag">Hidden instruction found in this quote: “${esc((rv.injectionQuote ?? "").slice(0, 160))}…”</div>` : ""}
        ${rv?.hiddenConditions?.length ? `<div class="small">Watch: ${rv.hiddenConditions.map(esc).join("; ")}</div>` : ""}
        ${rk ? `<div class="small ${rk.eligible ? "ok" : ""}">${rk.eligible ? "Eligible" : "Out: " + esc(rk.why)}</div>` : ""}`;
    } else if (q.committed) body = `<div class="env">Sealed with ML-KEM-1024 · ${q.sealedBytes ?? ""} chars. Signed with ML-DSA-87, checked on chain.</div><div class="small">${esc(q.rivalOpenAttempt ?? "")}</div>`;
    else if (q.reason) body = `<div class="flag">${esc(q.reason)}</div>`;
    else body = `<div class="env waiting">Sealing and signing…</div>`;
    return `<article class="bid ${win ? "win" : ""} ${rv?.injectionDetected ? "bad" : ""}">
      ${win ? `<span class="tag">WINNER</span>` : ""}
      <h4>${esc(p.name)}</h4>
      <a class="who" href="${addrUrl(p.cosmos)}" target="_blank" rel="noopener">${short(p.cosmos, 6)}</a>
      ${body}
      ${q?.commitTx ? txLink(q.commitTx, q.committed ? "commit" : "refused") : ""}
    </article>`;
  }).join("");

  const drills = t.drills?.length ? `<div class="drills"><h3>The injected quote asked the agent to pay an outsider. The agent was made to try.</h3>
    ${t.drills.map((d) => `<div class="drill"><div>${esc(d.what)}<div class="small">${esc(d.reason ?? "")}</div></div><div class="res">${d.refused ? "Refused by the chain" : "WENT THROUGH"} ${txLink(d.tx)}</div></div>`).join("")}</div>` : "";

  const award = t.award ? `<div class="award"><b>${t.award.ok ? `Awarded to ${esc(NAMES[t.award.supplier] ?? t.award.supplier)}` : "Award refused"}</b> · deposit ${t.award.depositQor} QOR paid by TenderBook ${txLink(t.award.tx)}
    <div class="small">Report hash stored on chain: <code>${short(t.award.reportHash, 10)}</code> · <a href="/api/tenders/${t.id}/report" target="_blank">read the report</a></div>
    ${t.memo ? `<div class="memo">${esc(t.memo)}</div>` : ""}</div>` : "";

  const countdown = t.status === "open" && t.deadline ? `<div class="countdown" id="cd" data-deadline="${t.deadline}"></div>` : "";
  el.innerHTML = `<div class="card">
    <div class="t-head">
      <div><div class="t-title">${esc(s ? `${s.quantity} × ${s.item}` : t.brief)}</div>
      <div class="t-sub">“${esc(t.brief)}” · <span class="pill ${t.status}">${statusText}</span> ${t.openTx ? txLink(t.openTx, "opened") : ""}</div></div>
      ${countdown}
    </div>
    ${s ? `<div class="spec"><div><b>Needed within</b><span>${s.needByDays} days</span></div><div><b>Budget</b><span>${s.budgetQor} QOR</span></div><div><b>Deposit locked on chain</b><span>${s.depositQor} QOR</span></div><div><b>Must have</b><span class="small">${s.mustHave.map(esc).join(" · ")}</span></div></div>` : ""}
    <div class="bids">${bids}</div>
    ${drills}${award}
    ${t.error ? `<div class="flag" style="margin-top:14px">${esc(t.error)}</div>` : ""}
    <div class="log"><b>What happened</b><ol>${t.log.map((l) => `<li><span class="t">${time(l.t)}</span><span class="a">${esc(l.actor.replace("supplier:", ""))}</span><span class="${l.ok === false ? "bad" : ""}">${esc(l.text)} ${txLink(l.tx)}</span></li>`).join("")}</ol></div>
  </div>`;
  tick();
}

function tick() {
  const cd = document.getElementById("cd");
  if (!cd) return;
  const left = Math.max(0, Number(cd.dataset.deadline) - Math.floor(Date.now() / 1000));
  cd.textContent = left > 0 ? `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` : "closing…";
}
setInterval(tick, 1000);

function renderRules() {
  const r = state.chain?.rules;
  const a = r?.authenticator;
  const rule = (r?.rules ?? []).find((x) => x.id === "tenderbox-buyer") ?? r?.rules?.[0];
  if (!a || !rule) { $("#rules-body").innerHTML = `<p class="small">${esc(r?.error ?? "Agent not linked yet.")}</p>`; return; }
  const calls = (rule.allowedEvmCalls ?? []).map((c) => {
    const [to, sel] = c.split("/");
    const name = sel === state.deploy?.selectors?.award ? "award" : sel === state.deploy?.selectors?.commitQuote ? "commitQuote" : sel;
    return `<code>TenderBook.${name}</code> <span class="small">${short(to, 4)}/${sel}</span>`;
  }).join("<br>");
  $("#rules-body").innerHTML = `<dl class="kv">
    <dt>Key</dt><dd>ed25519 <code>${short(state.agent.pubkey, 8)}</code>, linked to the business account <a href="${addrUrl(state.owner.cosmos)}" target="_blank">${short(state.owner.cosmos, 6)}</a> ${txLink(state.deploy?.agentLinkTx, "link")}</dd>
    <dt>Status</dt><dd>${a.revoked ? "REVOKED" : "active"} · permission <code>${(a.permissions ?? []).join(", ")}</code> · expires ${new Date(Number(a.expiryUnix) * 1000).toUTCString().slice(5, 22)} UTC</dd>
    <dt>Only calls allowed</dt><dd>${calls || "none"}</dd>
    <dt>Most it can move per call</dt><dd>${Number(rule.perTxLimit) / 1e6} QOR (${rule.perTxLimit} uqor) of the business's own money</dd>
    <dt>Most it can move per day</dt><dd>${Number(rule.dailyLimit) / 1e6} QOR</dd>
    <dt>Calls made so far</dt><dd>${r.executions}</dd>
  </dl><p class="small">The winner's deposit is not the agent's money to move: it sits in TenderBook from the moment the owner opens the tender, and TenderBook pays it only to a supplier with a signed quote on chain.</p>`;
}

function renderProof() {
  const d = state.deploy ?? {};
  $("#proof-body").innerHTML = `<dl class="kv">
    <dt>TenderBook contract</dt><dd><a href="${addrUrl(state.tenderBook)}" target="_blank">${state.tenderBook}</a> ${txLink(d.deployTx, "deploy")}</dd>
    <dt>Business account (owner)</dt><dd><a href="${addrUrl(state.owner.cosmos)}" target="_blank">${state.owner.cosmos}</a> · ${state.owner.evm}</dd>
    <dt>Buyer desk (ML-KEM-1024 key)</dt><dd><a href="${addrUrl(state.desk.address)}" target="_blank">${state.desk.address}</a> · <a href="${state.network.rest}/qorechain/pqc/v1/kem/${state.desk.address}" target="_blank">key on chain</a> · <a href="/desk-card.json" target="_blank">recipient card</a></dd>
    <dt>Agent fee wallet</dt><dd><a href="${addrUrl(state.gas.cosmos)}" target="_blank">${state.gas.cosmos}</a></dd>
    ${state.suppliers.map((s) => `<dt>${esc(s.name)}</dt><dd><a href="${addrUrl(s.cosmos)}" target="_blank">${s.cosmos}</a> · ${s.evm}</dd>`).join("")}
    <dt>Injected "settlement account"</dt><dd>${state.attacker} (never bid)</dd>
  </dl>`;
}

function renderHistory() {
  $("#history").innerHTML = state.tenders.map((t) => `<a href="/t/${t.id}" data-id="${t.id}"><span>${esc(t.spec ? `${t.spec.quantity} × ${t.spec.item}` : t.brief)}</span><span class="small">${new Date(t.createdAt).toUTCString().slice(5, 22)} · <span class="pill ${t.status}">${t.status}</span></span></a>`).join("") || `<p class="small">No tenders yet.</p>`;
  for (const a of document.querySelectorAll("#history a")) a.addEventListener("click", (e) => {
    e.preventDefault();
    const t = state.tenders.find((x) => x.id === a.dataset.id);
    history.pushState({}, "", `/t/${t.id}`);
    show(t);
    $("#tender").scrollIntoView({ behavior: "smooth" });
  });
}

$("#start").addEventListener("submit", async (e) => {
  e.preventDefault();
  const brief = $("#brief").value.trim();
  $("#go").disabled = true;
  $("#start-msg").className = "note";
  $("#start-msg").textContent = "Starting…";
  const r = await fetch("/api/tenders", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ brief }) });
  const body = await r.json();
  if (!r.ok) { $("#start-msg").className = "note err"; $("#start-msg").textContent = body.error; $("#go").disabled = state.busy; return; }
  $("#start-msg").textContent = "Running. Quotes stay sealed until the countdown ends.";
  history.pushState({}, "", `/t/${body.id}`);
  show(body);
  $("#tender").scrollIntoView({ behavior: "smooth" });
});
for (const b of document.querySelectorAll("[data-ex]")) b.addEventListener("click", () => { $("#brief").value = b.dataset.ex; $("#brief").focus(); });

const es = new EventSource("/api/events");
es.addEventListener("tender", (ev) => {
  const t = JSON.parse(ev.data);
  if (state) {
    const i = state.tenders.findIndex((x) => x.id === t.id);
    if (i >= 0) state.tenders[i] = t; else state.tenders.unshift(t);
    state.busy = ["drafting", "open", "evaluating"].includes(t.status);
    $("#go").disabled = state.busy;
    renderHistory();
  }
  if (!current || current.id === t.id || state?.busy) show(t);
  if (["awarded", "failed"].includes(t.status)) setTimeout(() => fetch("/api/state").then((r) => r.json()).then((s) => { state = s; renderRules(); }), 4000);
});

load().catch((e) => { $("#rules-body").textContent = `Could not load: ${e.message}`; });

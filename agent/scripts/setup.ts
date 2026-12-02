// setup.ts: bring the Tenderbox cast onto qorechain-diana, step by step.
//
//   npm run setup -- keys         create testnet keys (agent/keys/accounts.json, never printed)
//   npm run setup -- status       every account: address, balance, ML-DSA-87 key, window, agent link
//   npm run setup -- distribute   the owner funds the gas wallet, the desk and the suppliers
//   npm run setup -- register     register ML-DSA-87 keys (owner, gas, suppliers) and the desk's ML-KEM-1024 key
//   npm run setup -- deploy       open a deploy window and deploy TenderBook
//   npm run setup -- link [hours] link the buyer agent: EVM calls to TenderBook.commitQuote/award only, 1 uqor cap
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { toFunctionSelector, type Hex } from "viem";
import { fetchPqcStatus } from "@qorechain/sdk";
import { fetchKemKey } from "@qorechain/qoreseal/network";
import {
  account, agentKey, balanceUqor, ensurePqcKey, send, openWindow, windowStatus, ownerWallet, publicClient,
  linkAgent, agentRules, uqor, REST, EXPLORER_TX, sleep,
} from "../src/chain.js";
import { loadDesk, registerDesk, deskCard } from "../src/seal.js";
import { loadKeys, createKeys } from "../src/keys.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEPLOY_FILE = join(HERE, "..", "deploy.json");
const ARTIFACT = join(HERE, "..", "..", "contracts", "out", "TenderBook.sol", "TenderBook.json");
const fmt = (u: bigint) => `${(Number(u) / 1e6).toFixed(3)} QOR`;

export function readDeploy(): any { return existsSync(DEPLOY_FILE) ? JSON.parse(readFileSync(DEPLOY_FILE, "utf8")) : {}; }
function writeDeploy(patch: any) { writeFileSync(DEPLOY_FILE, JSON.stringify({ ...readDeploy(), ...patch }, null, 2) + "\n"); }

export const SELECTORS = {
  commitQuote: toFunctionSelector("commitQuote(bytes32,address,bytes32,bytes)"),
  award: toFunctionSelector("award(bytes32,address,uint256,bytes32)"),
};

async function cast() {
  const k = loadKeys();
  const owner = await account(k.owner);
  const gas = await account(k.gas);
  const desk = loadDesk(k.desk);
  const agent = agentKey(k.agent);
  const suppliers = await Promise.all(k.suppliers.map(async (s) => ({ id: s.id, acc: await account(s.mnemonic) })));
  return { k, owner, gas, desk, agent, suppliers };
}

const cmds: Record<string, (...a: string[]) => Promise<void>> = {
  async keys() {
    createKeys();
    const c = await cast();
    console.log("keys created (agent/keys/accounts.json, git-ignored). Addresses:");
    console.log(`  owner    ${c.owner.cosmos}   <- send test QOR here from QoreX`);
    console.log(`  gas      ${c.gas.cosmos}`);
    console.log(`  desk     ${c.desk.address}`);
    for (const s of c.suppliers) console.log(`  ${s.id.padEnd(8)} ${s.acc.cosmos}`);
  },

  async status() {
    const c = await cast();
    const row = async (name: string, addr: string) => {
      const pq: any = await fetchPqcStatus({ rest: REST, address: addr });
      console.log(`  ${name.padEnd(10)} ${addr}  ${fmt(await balanceUqor(addr)).padStart(12)}  ML-DSA-87 ${pq.registered ? "yes" : "no"}`);
    };
    await row("owner", c.owner.cosmos);
    await row("gas", c.gas.cosmos);
    await row("desk", c.desk.address);
    const kem: any = await fetchKemKey({ rest: REST, address: c.desk.address } as any);
    console.log(`  ${"".padEnd(10)} desk ML-KEM-1024 key on chain: ${kem.registered ? "yes" : "no"}`);
    for (const s of c.suppliers) await row(s.id, s.acc.cosmos);
    const w = await windowStatus(c.owner.cosmos);
    console.log(`  owner EVM window: ${w ? JSON.stringify(w, (_k, v) => (typeof v === "bigint" ? v.toString() : v)).slice(0, 300) : "none"}`);
    const d = readDeploy();
    if (d.tenderBook) {
      console.log(`  TenderBook ${d.tenderBook}`);
      try { const r = await agentRules(c.owner, c.agent); console.log(`  agent: ${JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? v.toString() : v)).slice(0, 600)}`); } catch (e: any) { console.log(`  agent: ${e.message}`); }
    }
  },

  async distribute() {
    const c = await cast();
    // QoreChain refuses classical-only transfers: the owner's ML-DSA-87 key must be on chain first
    const reg = await ensurePqcKey(c.owner);
    if (reg) { console.log(`  owner: ML-DSA-87 registered ${EXPLORER_TX}${reg}`); writeDeploy({ registration: { ...(readDeploy().registration ?? {}), pqc_owner: reg } }); await sleep(3000); }
    const plan: [string, string, number][] = [
      ["gas", c.gas.cosmos, 6],
      ["desk", c.desk.address, 1.5],
      ...c.suppliers.map((s) => [s.id, s.acc.cosmos, 1.5] as [string, string, number]),
    ];
    for (const [name, to, qor] of plan) {
      if ((await balanceUqor(to)) >= uqor(qor) / 2n) { console.log(`  ${name}: already funded`); continue; }
      const r = await send(c.owner, to, uqor(qor), `Tenderbox: fund ${name}`);
      console.log(`  ${name}: ${qor} QOR  ${r.code ? `REFUSED ${r.rawLog}` : EXPLORER_TX + r.hash}`);
    }
  },

  async register() {
    const c = await cast();
    const out: Record<string, string> = {};
    for (const [name, acc] of [["owner", c.owner], ["gas", c.gas], ...c.suppliers.map((s) => [s.id, s.acc])] as [string, any][]) {
      const tx = await ensurePqcKey(acc);
      console.log(`  ${name}: ML-DSA-87 ${tx ? `registered ${EXPLORER_TX}${tx}` : "already registered"}`);
      if (tx) out[`pqc_${name}`] = tx;
    }
    const d = await registerDesk(c.desk);
    console.log(`  desk: ML-DSA-87 ${d.pqTx ?? "already"}  ML-KEM-1024 ${d.kemTx ?? "already"}`);
    writeFileSync(join(HERE, "..", "desk-card.json"), JSON.stringify(deskCard(c.desk), null, 2) + "\n");
    writeDeploy({ registration: { ...(readDeploy().registration ?? {}), ...out, ...(d.pqTx ? { pqc_desk: d.pqTx } : {}), ...(d.kemTx ? { kem_desk: d.kemTx } : {}) } });
    console.log("  desk recipient card written to agent/desk-card.json");
  },

  async deploy() {
    const c = await cast();
    if (!existsSync(ARTIFACT)) throw new Error("build the contract first: cd contracts && forge build");
    const art = JSON.parse(readFileSync(ARTIFACT, "utf8"));
    const win = await openWindow(c.owner, { blocks: 300, maxTxs: 2, maxValueUqor: uqor(3) });
    console.log(`  deploy window opened ${EXPLORER_TX}${win.hash}`);
    const wallet = ownerWallet(c.owner);
    const hash = await (wallet as any).deployContract({ abi: art.abi, bytecode: art.bytecode.object as Hex, gas: 3_000_000n });
    const r = await publicClient.waitForTransactionReceipt({ hash });
    console.log(`  TenderBook ${r.contractAddress}  status ${r.status}  tx ${hash}`);
    writeDeploy({ tenderBook: r.contractAddress, deployTx: hash, deployBlock: Number(r.blockNumber), owner: c.owner.evm, ownerCosmos: c.owner.cosmos, deployWindowTx: win.hash });
  },

  async link(hours = "48") {
    const c = await cast();
    const d = readDeploy();
    if (!d.tenderBook) throw new Error("deploy first");
    const r = await linkAgent(c.owner, c.agent, { tenderBook: d.tenderBook, selectors: [SELECTORS.commitQuote, SELECTORS.award], hours: Number(hours) });
    console.log(`  agent linked ${EXPLORER_TX}${r.hash}  hybrid ${r.hybrid}`);
    await sleep(3000);
    console.log(JSON.stringify(await agentRules(c.owner, c.agent), (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2).slice(0, 2000));
    writeDeploy({ agentLinkTx: r.hash, agentPubkey: Buffer.from(c.agent.pk).toString("hex"), selectors: SELECTORS });
  },
};

// Close tenders that ended without a winner: TenderBook refunds the escrow to the owner.
//   npx tsx --env-file=../.env scripts/setup.ts cancel 0x<tender id> [0x<tender id> ...]
cmds.cancel = async (...ids: string[]) => {
  const c = await cast();
  const d = readDeploy();
  const abi = [{ type: "function", name: "cancel", stateMutability: "nonpayable", inputs: [{ name: "id", type: "bytes32" }], outputs: [] }] as const;
  const win = await openWindow(c.owner, { blocks: 600, maxTxs: ids.length, maxValueUqor: 2_000_000n * BigInt(ids.length), targets: [d.tenderBook] });
  console.log(`  window ${EXPLORER_TX}${win.hash}`);
  await sleep(4000);
  const wallet = ownerWallet(c.owner);
  for (const id of ids) {
    const hash = await wallet.writeContract({ address: d.tenderBook as Hex, abi, functionName: "cancel", args: [id as Hex], gas: 200_000n, chain: wallet.chain } as any);
    const r = await publicClient.waitForTransactionReceipt({ hash });
    console.log(`  cancel ${id.slice(0, 12)}…  ${r.status}  tx ${hash}`);
  }
};

const [cmd = "status", ...args] = process.argv.slice(2);
if (!cmds[cmd]) { console.error(`use: ${Object.keys(cmds).join(" | ")}`); process.exit(1); }
cmds[cmd](...args).catch((e) => { console.error(`error: ${e?.stack ?? e}`); process.exitCode = 1; });

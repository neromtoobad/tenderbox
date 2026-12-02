// chain.ts: QoreChain diana testnet plumbing for Tenderbox.
// Accounts, hybrid (secp256k1 + ML-DSA-87) native transactions, the owner's
// scoped EVM window, and the buyer agent's linked ed25519 key.
import { StargateClient } from "@cosmjs/stargate";
import { ed25519 } from "@noble/curves/ed25519";
import {
  EthNativeSigner, deriveUnifiedAccount, fetchPqcStatus, buildRegisterPqcKeyMsg, signProofOfPossession,
  openEvmWindowMsg, fetchEvmWindow, signAuthenticatorLinkEd25519, linkAuthenticatorMsgs,
  buildPhantomExecuteEvm, fetchAuthNonce, fetchSpendingRules, fetchAuthenticators, decodeAuthenticatorExecutions,
  resolveEvmAuthDigestVersion, MSG_SEND_TYPE_URL, type UnifiedAccount,
} from "@qorechain/sdk";
import { createPublicClient, createWalletClient, defineChain, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

export const CHAIN_ID = "qorechain-diana";
export const REST = process.env.QORE_REST ?? "https://api-testnet.qore.host";
export const RPC = process.env.QORE_RPC ?? "https://rpc-testnet.qore.host";
export const EVM_RPC = process.env.QORE_EVM_RPC ?? "https://evm-testnet.qore.host";
export const EXPLORER_TX = "https://explore.qore.network/tx/";

export const diana = defineChain({
  id: 9800,
  name: "QoreChain diana",
  nativeCurrency: { name: "QOR", symbol: "QOR", decimals: 18 },
  rpcUrls: { default: { http: [EVM_RPC] } },
});
export const publicClient = createPublicClient({ chain: diana, transport: http(undefined, { retryCount: 6, retryDelay: 800 }) });

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const uqor = (qor: number) => BigInt(Math.round(qor * 1e6));
export const wei = (qor: number) => uqor(qor) * 10n ** 12n;

export async function getJson(path: string): Promise<any> {
  const r = await fetch(`${REST}${path}`);
  return r.ok ? r.json() : null;
}

export async function balanceUqor(addr: string): Promise<bigint> {
  const b = await getJson(`/cosmos/bank/v1beta1/balances/${addr}/by_denom?denom=uqor`);
  return BigInt(b?.balance?.amount ?? 0);
}

export const account = (mnemonic: string) => deriveUnifiedAccount(mnemonic, 0);

export type Agent = { sk: Uint8Array; pk: Uint8Array; wallet: { publicKey: Uint8Array; signMessage(m: Uint8Array): Promise<{ signature: Uint8Array }> } };
export function agentKey(hexKey: string): Agent {
  const sk = Uint8Array.from(Buffer.from(hexKey, "hex"));
  const pk = ed25519.getPublicKey(sk);
  return { sk, pk, wallet: { publicKey: pk, async signMessage(m: Uint8Array) { return { signature: ed25519.sign(m, sk) }; } } };
}

// One transaction at a time per account, so sequences never collide.
const queues = new Map<string, Promise<unknown>>();
function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  queues.set(key, next);
  return next;
}

export type TxResult = { hash: string; code: number; rawLog?: string; events: any[]; msgResponses: any[]; hybrid: boolean };

/** Sign with both keys (or classical only, for the one-time key registration) and wait for the block. */
export function broadcast(acc: UnifiedAccount, messages: any[], memo = "", mode: "hybrid" | "classical" = "hybrid", minGas = 0): Promise<TxResult> {
  return serial(acc.cosmos, async () => {
    const a = await getJson(`/cosmos/auth/v1beta1/accounts/${acc.cosmos}`);
    const base = a?.account?.base_account ?? a?.account ?? {};
    const signer = new EthNativeSigner(acc, { signMode: mode, rest: REST });
    const transport = await StargateClient.connect(RPC);
    const req: any = { chainId: CHAIN_ID, accountNumber: BigInt(base.account_number ?? 0), sequence: BigInt(base.sequence ?? 0), memo, messages };
    try {
      let gasLimit = 1_200_000;
      try { const sim = await (signer as any).simulate?.(transport, req); if (sim) gasLimit = Math.ceil(Number(sim) * 1.5); } catch { /* keep default */ }
      gasLimit = Math.max(gasLimit, minGas);
      const fee = { amount: [{ denom: "uqor", amount: String(Math.ceil(gasLimit * 0.15)) }], gas: String(gasLimit) };
      const res: any = await signer.signAndBroadcast(transport, { ...req, fee });
      const hash = res.transactionHash;
      if (res.code) return { hash, code: res.code, rawLog: res.rawLog, events: res.events ?? [], msgResponses: [], hybrid: false };
      const t = await waitTx(hash);
      const ev = (t?.tx_response?.events ?? []) as any[];
      const hybrid = ev.some((e) => e.type === "pqc_hybrid_verify" && e.attributes?.some((x: any) => x.key === "status" && x.value === "verified"));
      return { hash, code: t?.tx_response?.code ?? 0, rawLog: t?.tx_response?.raw_log, events: ev, msgResponses: res.msgResponses ?? [], hybrid };
    } finally { transport.disconnect(); }
  });
}

export async function waitTx(hash: string): Promise<any> {
  for (let i = 0; i < 30; i++) {
    const t = await getJson(`/cosmos/tx/v1beta1/txs/${hash}`);
    if (t) return t;
    await sleep(1500);
  }
  return null;
}

/** Register the account's ML-DSA-87 key on chain, once (the only classical-only tx the chain accepts). */
export async function ensurePqcKey(acc: UnifiedAccount): Promise<string | null> {
  const st = await fetchPqcStatus({ rest: REST, address: acc.cosmos });
  if (st.registered) return null;
  const pop = signProofOfPossession({ chainId: CHAIN_ID, account: acc.cosmos, keypair: acc.pqc });
  const msg = buildRegisterPqcKeyMsg(acc.cosmos, { pqcKeypair: acc.pqc, proofOfPossession: pop });
  const r = await broadcast(acc, [msg], "Tenderbox: register ML-DSA-87 key", "classical");
  if (r.code) throw new Error(`key registration refused: ${r.rawLog}`);
  return r.hash;
}

export async function send(from: UnifiedAccount, to: string, amountUqor: bigint, memo = ""): Promise<TxResult> {
  const msg = { typeUrl: MSG_SEND_TYPE_URL, value: { fromAddress: from.cosmos, toAddress: to, amount: [{ denom: "uqor", amount: amountUqor.toString() }] } };
  return broadcast(from, [msg], memo);
}

/**
 * Open the owner's EVM window. With `targets`, only transactions to those
 * contracts are admitted (contract creation is refused), within `blocks`,
 * `maxTxs` and `maxValueUqor` (value plus the most each tx could pay in fees).
 */
export async function openWindow(acc: UnifiedAccount, opts: { blocks: number; maxTxs: number; maxValueUqor: bigint; targets?: string[] }): Promise<TxResult> {
  const m: any = openEvmWindowMsg({ sender: acc.cosmos, blocks: BigInt(opts.blocks), maxTxs: BigInt(opts.maxTxs), maxValue: opts.maxValueUqor, ...(opts.targets ? { allowedTargets: opts.targets } : {}) } as any);
  const r = await broadcast(acc, [m], opts.targets ? "Tenderbox: scoped EVM window (TenderBook only)" : "Tenderbox: EVM window for deploy");
  if (r.code) throw new Error(`window refused: ${r.rawLog}`);
  await sleep(4000);
  return r;
}

export async function windowStatus(addr: string): Promise<any> {
  try { return await fetchEvmWindow({ rest: REST, address: addr } as any); } catch { return null; }
}

/** An EVM wallet client for the owner's own (windowed) EVM transactions. */
export function ownerWallet(acc: UnifiedAccount) {
  return createWalletClient({ account: privateKeyToAccount(acc.privateKey as Hex), chain: diana, transport: http(undefined, { retryCount: 6, retryDelay: 800 }) });
}

/**
 * Link the buyer agent's ed25519 key to the owner account. The chain will let
 * that key do exactly what the rule says: EVM calls to TenderBook.commitQuote
 * and TenderBook.award, and move at most 1 uqor of the owner's own balance.
 */
export async function linkAgent(owner: UnifiedAccount, agent: Agent, opts: { tenderBook: string; selectors: string[]; hours: number }) {
  const proof = signAuthenticatorLinkEd25519({ chainId: CHAIN_ID, account: owner.cosmos, privateKey: agent.sk } as any);
  const msgs = linkAuthenticatorMsgs({
    owner: owner.cosmos,
    chainId: CHAIN_ID,
    ...(proof as any),
    permissions: ["evm"],
    expiryUnix: Math.floor(Date.now() / 1000) + opts.hours * 3600,
    label: "Tenderbox buyer agent",
    spendingRule: {
      id: "tenderbox-buyer",
      enabled: true,
      perTxLimit: "1",
      dailyLimit: "1",
      allowedDenoms: ["uqor"],
      allowedEvmCalls: opts.selectors.map((s) => `${opts.tenderBook.toLowerCase()}/${s}`),
    },
  } as any);
  const r = await broadcast(owner, msgs, "Tenderbox: link buyer agent (TenderBook calls only)");
  if (r.code) throw new Error(`link refused: ${r.rawLog}`);
  return r;
}

export async function agentRules(owner: UnifiedAccount, agent: Agent) {
  const [rules, auths, nonce] = await Promise.all([
    fetchSpendingRules({ rest: REST, address: owner.cosmos }),
    fetchAuthenticators({ rest: REST, address: owner.cosmos }),
    fetchAuthNonce({ rest: REST, address: owner.cosmos, pubkey: agent.pk }),
  ]);
  const hex = Buffer.from(agent.pk).toString("hex");
  const me = (auths as any[]).find((a) => a.pubkeyHex?.toLowerCase() === hex);
  return { rules: (rules as any).rules, authenticator: me ?? null, executions: Number((nonce as any).nonce) };
}

export type ExecResult = { hash: string; ok: boolean; reason?: string; hybrid: boolean };

/**
 * The agent acts: its ed25519 key signs an EVM call from the owner's account,
 * and the gas wallet submits it. The chain checks the key, its permission and
 * its spending rule; a refusal lands on chain as success=false with a reason.
 */
const AGENT_CALL_GAS = 1_000_000n;

export async function agentExecuteEvm(owner: UnifiedAccount, gas: UnifiedAccount, agent: Agent, call: { to: string; data?: Hex; valueWei?: bigint; memo: string }): Promise<ExecResult> {
  return serial(`agent:${owner.cosmos}`, async () => {
    const { nonce } = (await fetchAuthNonce({ rest: REST, address: owner.cosmos, pubkey: agent.pk })) as any;
    let digestVersion: any;
    try { digestVersion = await resolveEvmAuthDigestVersion({ rest: REST } as any); } catch { digestVersion = "v2"; }
    const msg: any = await buildPhantomExecuteEvm({
      wallet: agent.wallet as any, relayer: gas.cosmos, chainId: CHAIN_ID, account: owner.cosmos,
      to: call.to, value: (call.valueWei ?? 0n).toString(), data: call.data ? Uint8Array.from(Buffer.from(call.data.slice(2), "hex")) : undefined,
      gasLimit: AGENT_CALL_GAS, nonce, digestVersion,
    });
    let r: TxResult;
    // the relayed tx must provision at least the gas the agent signed for the inner call
    try { r = await broadcast(gas, [msg], call.memo, "hybrid", Number(AGENT_CALL_GAS) + 400_000); } catch (e: any) {
      return { hash: "", ok: false, reason: String(e?.message ?? e).slice(0, 300), hybrid: false };
    }
    if (r.code) return { hash: r.hash, ok: false, reason: r.rawLog, hybrid: r.hybrid };
    const [x] = decodeAuthenticatorExecutions({ msgResponses: r.msgResponses, events: r.events } as any, [msg]) as any[];
    if (x && !x.success) return { hash: r.hash, ok: false, reason: x.reason || x.vmError || "execution failed", hybrid: r.hybrid };
    return { hash: r.hash, ok: true, hybrid: r.hybrid };
  });
}

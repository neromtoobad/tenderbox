// seal.ts: sealed quotes with QoreSeal (ML-KEM-1024 + X25519 hybrid).
// The buyer desk is a QoreChain account whose ML-KEM-1024 key is registered on
// chain. Suppliers read that key from the chain and seal their quotes to it in
// their own process; only the desk's secret key opens them.
import { encodeSecp256k1Pubkey } from "@cosmjs/amino";
import { encodePubkey, makeAuthInfoBytes } from "@cosmjs/proto-signing";
import { TxBody } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import {
  addressFromPublicKey, buildRegisterPqKeyMessage, deriveCanonicalPqKey, deriveClassicalKey, signHybrid,
} from "@qorechain/qoresign";
import { fetchPqKeyStatus, simulateTx, submitWithSignBytesFallback, broadcastTx } from "@qorechain/qoresign/network";
import {
  buildRegisterKemKeyMessage, deriveSealKeys, describeKemRegistryError, open, signRecipientCard, verifyRecipientCard,
  envelopeToText, envelopeFromText, toHex,
} from "@qorechain/qoreseal";
import { fetchKemKey, sealToAddresses } from "@qorechain/qoreseal/network";
import { sha256 } from "@noble/hashes/sha2.js";
import { CHAIN_ID, REST, getJson, sleep } from "./chain.js";

export const PURPOSE = "tenderbox-quote-v1";

export type Desk = ReturnType<typeof loadDesk>;
export function loadDesk(mnemonic: string) {
  const classical = deriveClassicalKey({ mnemonic });
  const address = addressFromPublicKey(classical.publicKey, "secp256k1").bech32 as string;
  const pq = deriveCanonicalPqKey({ mnemonic, address });
  const keys = deriveSealKeys({ mnemonic, index: 0 });
  return { classical, address, pq, keys };
}

async function sendTx(d: Desk, msgs: any[], mode: "hybrid" | "classicalOnly", memo: string): Promise<string> {
  const info = (await getJson(`/cosmos/auth/v1beta1/account_info/${d.address}`))?.info;
  if (!info) throw new Error(`desk ${d.address} does not exist on chain yet: fund it first`);
  const bodyBytes = TxBody.encode(TxBody.fromPartial({ messages: msgs, memo })).finish();
  const sign = (gas: bigint) => signHybrid({
    chainId: CHAIN_ID,
    accountNumber: BigInt(info.account_number),
    bodyBytes,
    authInfoBytes: makeAuthInfoBytes(
      [{ pubkey: encodePubkey(encodeSecp256k1Pubkey(d.classical.publicKey)), sequence: BigInt(info.sequence ?? "0") }],
      [{ denom: "uqor", amount: ((gas + 9n) / 10n).toString() }],
      Number(gas), undefined, undefined, 1,
    ),
    classicalKey: d.classical,
    pqKey: d.pq,
    mode,
  } as any).txBytes;
  const sim: any = await simulateTx({ rest: REST, txBytes: sign(600_000n) } as any);
  const res: any = mode === "hybrid"
    ? await submitWithSignBytesFallback({ rest: REST, chainId: CHAIN_ID, sign: () => sign(sim.suggestedGasLimit) } as any)
    : await broadcastTx({ rest: REST, txBytes: sign(sim.suggestedGasLimit) } as any);
  if (res.code !== 0) throw new Error(`refused: ${describeKemRegistryError(res.codespace, res.code) ?? res.log}`);
  for (let i = 0; i < 40; i++) {
    const tx = await getJson(`/cosmos/tx/v1beta1/txs/${res.txhash}`);
    if (tx) {
      if (tx.tx_response.code !== 0) throw new Error(`failed in block: ${tx.tx_response.raw_log}`);
      return res.txhash;
    }
    await sleep(1500);
  }
  throw new Error(`${res.txhash} was not committed`);
}

/** Put the desk's ML-DSA-87 and ML-KEM-1024 public keys on chain (once). */
export async function registerDesk(d: Desk): Promise<{ pqTx?: string; kemTx?: string }> {
  const out: { pqTx?: string; kemTx?: string } = {};
  const pq: any = await fetchPqKeyStatus({ rest: REST, address: d.address } as any);
  if (!pq.registered) {
    const msg = buildRegisterPqKeyMessage({ chainId: CHAIN_ID, account: d.address, pqKey: d.pq, classicalPublicKey: d.classical.publicKey } as any);
    out.pqTx = await sendTx(d, [msg], "classicalOnly", "Tenderbox desk: register ML-DSA-87 key");
  }
  const kem: any = await fetchKemKey({ rest: REST, address: d.address } as any);
  if (!(kem.registered && toHex(kem.publicKey) === toHex(d.keys.mlkemPublicKey))) {
    out.kemTx = await sendTx(d, [buildRegisterKemKeyMessage({ sender: d.address, mlkemPublicKey: d.keys.mlkemPublicKey } as any)], "hybrid", "Tenderbox desk: register ML-KEM-1024 key");
  }
  return out;
}

/** The desk's recipient card: binds its X25519 key to its on-chain keys, signed with both. */
export function deskCard(d: Desk) {
  return signRecipientCard({ chainId: CHAIN_ID, address: d.address, keys: d.keys, classicalKey: d.classical, pqKey: d.pq } as any);
}

/** A supplier seals its quote to the desk: the ML-KEM key comes from the chain, the card is checked against it. */
export async function sealQuote(deskAddress: string, card: any, quote: unknown): Promise<{ envelope: Uint8Array; armored: string; hash: `0x${string}` }> {
  const kem: any = await fetchKemKey({ rest: REST, address: deskAddress } as any);
  if (!kem.registered) throw new Error("the buyer desk has no ML-KEM-1024 key on chain");
  const pq: any = await fetchPqKeyStatus({ rest: REST, address: deskAddress } as any);
  verifyRecipientCard({ card, chainId: CHAIN_ID, address: deskAddress, mlkemPublicKey: kem.publicKey, pqPublicKey: pq.publicKey } as any);
  const envelope: Uint8Array = await sealToAddresses({
    rest: REST, chainId: CHAIN_ID, purpose: PURPOSE,
    recipients: [{ address: deskAddress, card }],
    plaintext: new TextEncoder().encode(JSON.stringify(quote)),
  } as any);
  return { envelope, armored: envelopeToText(envelope), hash: envelopeHash(envelope) };
}

export function armoredHash(armored: string): `0x${string}` {
  return envelopeHash(envelopeFromText(armored));
}

export function envelopeHash(envelope: Uint8Array): `0x${string}` {
  return `0x${Buffer.from(sha256(envelope)).toString("hex")}`;
}

/** Only the desk can do this. */
export function openQuote(d: Desk, armored: string): any {
  const pt = open({ chainId: CHAIN_ID, purpose: PURPOSE, envelope: envelopeFromText(armored), keys: d.keys } as any);
  return JSON.parse(new TextDecoder().decode(pt));
}

/** Anyone else (a rival supplier, us without the desk key) fails. */
export function tryOpenWith(keysMnemonic: string, armored: string): { opened: boolean; error?: string } {
  try {
    open({ chainId: CHAIN_ID, purpose: PURPOSE, envelope: envelopeFromText(armored), keys: deriveSealKeys({ mnemonic: keysMnemonic, index: 0 }) } as any);
    return { opened: true };
  } catch (e: any) {
    return { opened: false, error: String(e?.code ?? e?.message ?? e) };
  }
}

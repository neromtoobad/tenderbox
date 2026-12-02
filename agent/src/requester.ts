// A visitor can sign their request with their own QoreX wallet. The page asks QoreX to send
// 1 uqor to the business account with the brief's sha256 in the memo; QoreX adds the hybrid
// secp256k1 + ML-DSA-87 signature and broadcasts. Here the server reads that transaction back
// from the chain and accepts the request only if it is exactly that, signed with ML-DSA-87.
import { createHash } from "node:crypto";
import { getJson } from "./chain.js";
import { PQC_HYBRID_TYPE_URL } from "@qorechain/qoresign";

export type Requester = { address: string; tx: string; mldsaSignatureBytes: number; at: string };

export const briefMemo = (brief: string) => `tenderbox brief sha256:${createHash("sha256").update(brief, "utf8").digest("hex")}`;
const MAX_AGE_MS = 30 * 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Throws a plain-language error when the transaction isn't a valid signed request for this brief. */
export async function verifyBriefTx(txHash: string, brief: string, ownerCosmos: string, used: (tx: string) => boolean): Promise<Requester> {
  const hash = txHash.replace(/^0x/, "").toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(hash)) throw new Error("That isn't a transaction hash.");
  if (used(hash)) throw new Error("That signed request was already used for a tender.");
  let res: any = null;
  for (let i = 0; i < 10 && !res?.tx_response; i++) {
    res = await getJson(`/cosmos/tx/v1beta1/txs/${hash}`).catch(() => null);
    if (!res?.tx_response) await sleep(2000);
  }
  const r = res?.tx_response, tx = res?.tx;
  if (!r) throw new Error("The signed request isn't on chain yet. Try again in a few seconds.");
  if (r.code !== 0) throw new Error(`The signed request failed on chain (code ${r.code}).`);
  const msgs = tx.body.messages ?? [];
  const send = msgs[0];
  if (msgs.length !== 1 || send?.["@type"] !== "/cosmos.bank.v1beta1.MsgSend" || send.to_address !== ownerCosmos) {
    throw new Error("The signed request must be one send to the business account.");
  }
  if (tx.body.memo !== briefMemo(brief)) throw new Error("The signed request is for a different brief.");
  const layer = (tx.body.extension_options ?? []).find((x: any) => x["@type"] === PQC_HYBRID_TYPE_URL);
  const sigBytes = layer?.pqc_signature ? Buffer.from(layer.pqc_signature, "base64").length : 0;
  if (sigBytes !== 4627) throw new Error("The request has no ML-DSA-87 signature layer, so it isn't accepted.");
  if (Date.now() - Date.parse(r.timestamp) > MAX_AGE_MS) throw new Error("That signed request is older than 30 minutes.");
  return { address: send.from_address, tx: hash, mldsaSignatureBytes: sigBytes, at: r.timestamp };
}

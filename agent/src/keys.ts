// keys.ts: the testnet keys of the Tenderbox cast. Local: agent/keys/accounts.json
// (git-ignored, mode 600). Deployed: TENDERBOX_KEYS (base64 of the same JSON).
// Never printed. qorechain-diana TESTNET only.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { generateMnemonic } from "@qorechain/sdk";

export const KEYS_FILE = process.env.TENDERBOX_KEYS_FILE ?? join(dirname(fileURLToPath(import.meta.url)), "..", "keys", "accounts.json");

export type SupplierSeed = { id: string; mnemonic: string };
export type Keys = {
  owner: string;          // the business: holds the money, opens tenders
  gas: string;            // the agent's fee wallet: submits the agent's signed calls, holds no business money
  desk: string;           // the buyer desk: its ML-KEM-1024 key receives sealed quotes
  agent: string;          // ed25519 secret key (hex) of the buyer agent, linked to the owner account
  suppliers: SupplierSeed[];
};

export const SUPPLIER_IDS = ["northwind", "kraftline", "papercraft", "crateco"] as const;

export function loadKeys(): Keys {
  if (process.env.TENDERBOX_KEYS) return JSON.parse(Buffer.from(process.env.TENDERBOX_KEYS, "base64").toString("utf8"));
  if (!existsSync(KEYS_FILE)) throw new Error(`no keys: run "npm run setup -- keys" first`);
  return JSON.parse(readFileSync(KEYS_FILE, "utf8"));
}

export function createKeys(): Keys {
  if (existsSync(KEYS_FILE)) throw new Error(`${KEYS_FILE} exists; not overwriting`);
  const k: Keys = {
    owner: generateMnemonic(256),
    gas: generateMnemonic(256),
    desk: generateMnemonic(256),
    agent: randomBytes(32).toString("hex"),
    suppliers: SUPPLIER_IDS.map((id) => ({ id, mnemonic: generateMnemonic(256) })),
  };
  mkdirSync(dirname(KEYS_FILE), { recursive: true, mode: 0o700 });
  writeFileSync(KEYS_FILE, JSON.stringify(k), { mode: 0o600 });
  return k;
}

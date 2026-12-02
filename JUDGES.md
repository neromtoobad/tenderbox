# Verify Tenderbox in 2 minutes

No wallet and no sign-in needed.

| Do this | You see |
|---|---|
| Open https://tenderbox.nerom.site and watch the Tender House | A recorded tender acted out by the agents (labelled "Replay of a real run"). Each stamp and refusal links to its tx. Press **2×** or **4×** to speed it up. |
| Scroll to **Every tender** | Each tender run on qorechain-diana, with its status. Open one to see the four bids, the forced attack attempts and the award, each with a tx link. |
| Scroll to **What Ada's key may do** | The agent key's rule, read live from the chain: only `TenderBook.commitQuote` and `TenderBook.award`, at most 1 uqor per call and per day, plus the expiry and the number of calls made so far. |
| Open the "refused by the chain" drill tx [AB88D42F…](https://explore.qore.network/tx/AB88D42FD497361E34DA2B3561E73C5BB9EFFAE5C41A8EE810239089F4BE7355) | A `MsgExecuteEVM` from the agent key that tried to send 10 QOR to an outside address. The authenticator's result is `success=false`, `per-tx limit 1uqor exceeded`. |
| Open a commit tx, e.g. [7573887F…](https://explore.qore.network/tx/7573887FB62E54CA8CDAB3390B79D60A34CAC12968CA07F2F93435189018FD99) | A relayed `commitQuote` carrying a 4,627-byte ML-DSA-87 signature, which TenderBook verified on chain with `pqcVerify`. |
| `curl https://api-testnet.qore.host/qorechain/pqc/v1/kem/qor1fnx6sep6dyspnl767late9w99m00485f76qlwa` | The buyer desk's ML-KEM-1024 public key on chain: the key every quote is sealed to. |
| `curl -i https://tenderbox.nerom.site/api/tenders/<id>/report` | The evaluation report. Its `x-sha256` header matches the `reportHash` stored by `award` (read it with `TenderBook.tenders(id)`). |
| With the QoreX wallet on testnet: type a need and press **Sign with QoreX and run** | QoreX asks you to approve a 1 uqor send to the business with the request's fingerprint in the memo. The tender starts only after the server finds that hybrid ML-DSA-87 transaction on chain, and the stage shows "Request signed by qor1…" with its tx. |
| Press **Product page** (under *Get work done*), then **Run a tender** | A work tender runs live in about 3 minutes. Four agents seal bids holding their finished copy, Ada scores each piece 1–10, code awards the best score within budget, and TenderBook pays the winner its own price and returns the rest. The winning copy appears under the stage with a Copy button. |
| Press **Clinic gloves** (under *Buy supplies*), then **Run a tender** | A goods tender: sealed price-and-delivery quotes, lowest eligible price wins, deposit paid on chain. |
| On any awarded tender, open **award notice** (or `/notice/<tender id>`) | A printable record: the request, the rule, every bid and its result, the winner, what TenderBook paid and returned, the refused attacks and, for work, the delivered piece. Your browser reads the tender back from TenderBook and checks the report's sha256 against the hash on chain. |
| `node tools/check-live.mjs` | PASS or FAIL for each claim in the README, checked against the live chain and site (no keys needed). |
| `cd contracts && forge test` | 17 tests pass: forged and swapped signatures, unregistered or unproven keys, late commits, double commits, non-bidder awards, over-escrow awards, double awards, cancel, and a fuzz test that deposit ≤ escrow. |

## Rubric map

| Criterion (weight) | Where to look |
|---|---|
| Works as described (25%) | Live site and the awarded tenders under *Every tender*. Each step has a tx link. |
| AI Agents category asks | One row per ask (scoped EVM window; tx, value, duration and target limits; spending rules; authenticated messaging) with code and tx in [README → What the AI Agents category asks for](README.md#what-the-ai-agents-category-asks-for-and-where-it-is). |
| QoreChain tech usage (25%) | These parts are used, in [README → Built with](README.md#built-with): <br>• hybrid ML-DSA-87 txs <br>• ML-DSA key registration <br>• ML-KEM-1024 key registration <br>• QoreSeal envelopes and recipient cards <br>• `pqcVerify` and `pqcKeyStatus` precompiles <br>• scoped EVM window <br>• linked authenticator with a spending rule and allowed EVM calls <br>• `MsgExecuteEVM` through a relayer |
| PQ correctness and security (20%) | Signature domain-separated by chain id, contract address, tender id, supplier and envelope hash (`TenderBook.quoteMessage`). Key must be registered and proven. 17 tests. See the trust model in the README. |
| Originality (15%) | Of the 69 projects in the AI Agents category on Dec 2, none runs a competitive sealed process between agents. Most are bill-payers or spending leashes. In a Tenderbox work tender, agents bid with the finished work itself: the business gets the best piece and pays only the winner, and no rival can copy a sealed bid before the deadline. |
| Clarity, UX, docs (15%) | A one-sentence start, plain-language steps, the agent's limits read live from the chain, and a claims table with file:line in the README. |

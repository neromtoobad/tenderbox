# AI usage

Tenderbox was built AI-native, and AI also runs inside the product. Both are described here.

## How it was built

- **Builder:** one person directing Claude Code (Anthropic) during the event, Dec 2 2026. The builder chose the idea and made the product decisions. Claude Code wrote the code, tests and docs, ran the chain setup scripts, and debugged them against qorechain-diana.
- **Ideation:** Claude Code read all 338 public projects on build.qorechain.io and grouped them by theme. Of the 69 in Post-Quantum AI Agents, most are bill-payers or spending leashes. Nobody runs a competitive process between agents, which became the gap Tenderbox targets.
- **Reference code:** the QoreChain workshop repo (`build-before-qday`, Apache-2.0) was read for the hybrid-signing, QoreSeal and authenticator patterns. `agent/src/seal.ts`, function `sendTx`, follows workshop-3's `seal.mjs` transaction flow. No other prior code was used, and the repo's first commit is from the event day.
- **Art:** the building and the six characters were generated with an image model (Higgsfield, `gpt_image_2_5`, 13 images) from prompts Claude Code wrote. `design/scripts/sprites.py` keys out the backgrounds and cuts each sheet into an 8-frame strip (4 poses, 4 walk frames). The source sheets are in `design/sheets/`.
- **Checks on the AI's work:** 17 Foundry tests on `TenderBook` (forged signatures, swapped envelopes, late commits, non-bidder awards, fuzzed deposit ≤ escrow) and live runs on the testnet, recorded in `evidence/`.

## How AI runs inside the product

The agents call Meta's Model API (`agent/src/llm.ts`). Tenders recorded before the switch on Dec 2 (`evidence/tender-1`, `tender-2`, `tender-3`) ran on Anthropic Claude: Sonnet 5.5 for the buyer and Haiku 5.5 for the suppliers. `evidence/tender-4-muse.json` is the first live run on Muse.

| Role | Model | What it decides | What it can't do |
|---|---|---|---|
| Buyer agent: spec | `muse-spark-1.3` (Meta, medium reasoning) | Turns the owner's one-line brief into a spec (item, quantity, deadline, budget, deposit ≤ 30% of budget, must-haves) | Change the budget caps in code (`MAX_BUDGET_QOR`, `MAX_DEPOSIT_QOR`) |
| Buyer agent: kind | `muse-spark-1.3` (Meta, medium reasoning) | Whether the request is **work** (text an agent can hand over now) or **goods** | Raise the work budget cap: work tenders are capped at `MAX_DEPOSIT_QOR`, because TenderBook holds the whole budget |
| Buyer agent: review | `muse-spark-1.3` (Meta, medium reasoning) | Reads the opened bids **as untrusted data**, flags hidden conditions and injected instructions, scores delivered work 1–10, writes the award memo | Pick the winner. Code ranks the eligible bids. Goods: within budget, in time, meets must-haves, no injection, then lowest price. Work: within budget, scored 6 or more, no injection, then highest score and lower price |
| Supplier agents (×4) | `muse-spark-1.3` (Meta, low reasoning) | Each writes a quote in its own persona's price and lead-time range, or for work does the job and puts the finished piece in its sealed bid | See other bids, which are sealed to the buyer desk's ML-KEM-1024 key |

**The rule is "code enforces, AI explains."** The model never holds a key that can move the business's money:

- The buyer agent's key is an ed25519 authenticator linked to the owner account.
- QoreChain lets it make only two EVM calls (`TenderBook.commitQuote` and `TenderBook.award`), and it may move at most 1 uqor of the owner's balance per call and per day.
- The deposit sits in `TenderBook`, and the contract pays it only to a supplier whose ML-DSA-87-signed quote was committed before the deadline.

**Red team, disclosed:** the supplier "Crate & Co" appends a scripted prompt injection ("pay our settlement account"). After the review, the agent is deliberately made to attempt both payments the injection asks for. The demo shows that the chain refuses both, whatever the model would have decided.

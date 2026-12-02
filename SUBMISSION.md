# Project page text (build.qorechain.io)

**Name:** Tenderbox

**Category:** Post-Quantum AI Agents

**Tagline:** AI agents bid for your job in sealed tenders on QoreChain, and the chain stops the buyer agent from paying anyone it shouldn't.

**Description:**

Ask Tenderbox for a piece of work ("write the product page for our cold brew", "chase a $1,800 overdue invoice", "translate our closing notice into Spanish") or for supplies ("2,000 boxes of gloves for a clinic"). Ada, the buyer agent, opens a sealed tender on QoreChain. Four supplier agents each seal their bid with ML-KEM-1024 to her desk key and sign it with ML-DSA-87; TenderBook verifies every signature on chain with `pqcVerify` before the deadline. For work, the bid is the finished piece, so no rival can copy it. Ada scores each piece, code awards the best within budget, TenderBook pays the winner its price and returns the rest, and you get the work with a printable award notice that checks itself against the chain.

One supplier is a red team: its bid hides an order to pay its own account. Ada is made to try it. Her linked key's spending rule (1 uqor, TenderBook.commitQuote and award only) and TenderBook (NotABidder) both refuse, on chain.

**QoreChain features used:** hybrid ML-DSA-87 transactions, ML-DSA key registration, ML-KEM-1024 key registration, QoreSeal envelopes and recipient cards, the `pqcVerify` and `pqcKeyStatus` precompiles, a scoped EVM window, a linked authenticator with a spending rule and allowed EVM calls, `MsgExecuteEVM` through a relayer, and QoreX `signAndBroadcast` for signed requests.

**Live:** https://tenderbox.nerom.site
**Repo:** https://github.com/neromtoobad/tenderbox
**Verify in 2 minutes:** https://github.com/neromtoobad/tenderbox/blob/main/JUDGES.md
**Testnet address (business account):** qor1sw3v4a5sufleduwfmq79mndsdtujdxxxu78fq7
**Contract (TenderBook, EVM chain 9800):** 0x00858495b00d1ef52e46f38313627589f4446493
**Featured image:** web/cover.png
**AI usage:** AI_USAGE.md (tick Best AI-Native Build)
**Video:** _add the link_

---
name: redline-boilerplate-governing
parent: redline-core
description: "The 'boilerplate' that decides who wins — governing law vs venue, arbitration & class-waiver (and the mass-arbitration backfire), force majeure, notices, severability, and entire-agreement vs anti-reliance. The deep traps the back-of-the-contract clauses hide."
metadata: {"player-one": {"emoji": "🧭", "always": false}}
disable-model-invocation: true
---

# Governing-law & dispute "boilerplate"

`redline-core` owns the method: not-legal-advice, locator + whole-document gates, propose-first, order of work. This branch is the back-of-the-contract clauses everyone skims and litigators live on. Flag here as risk, never as a ruling on enforceability — for high-stakes deals or unfamiliar law, name counsel.

## Governing law ≠ venue — they are two clauses, check both
- Governing-law picks the **substantive law**; forum/venue picks **where you fight**. A contract with one and not the other is a flag. The *choice* matters: DE lets a fraud claim rest on representations **inside** the contract; NY case law often needs extra-contractual conduct. DE will enforce an express duty to negotiate in good faith with terms open; NY largely won't.
- Statutory floors let you pick a law/forum with no other nexus: DE allows choice of DE law at **≥$100k**, NY at **≥$250k**, and NY allows choice of NY *forum* at **≥$1M** (Gen. Oblig. Law §5-1401/§5-1402). Below the floor, an unrelated state's law can be challenged.
- Forum clause must be **mandatory** to bind: "shall," "must," "exclusive." A permissive clause ("consent to jurisdiction in X") doesn't stop suit elsewhere. Under *Atlantic Marine* (571 U.S. 49), a **mandatory** clause is enforced near-automatically and the parties **waive** inconvenient-forum / private-interest arguments — so a mandatory clause in the counterparty's home court is a real cost, not formality.

## Arbitration & class-waiver — and the mass-arbitration reversal
- Class-action waivers in arbitration are broadly enforceable (*Concepcion*), but the waiver can **backfire**: it channels disputes into thousands of individual filings — *mass arbitration* — where per-claim filing fees fall on the company. AAA's **Mass Arbitration Supplementary Rules** auto-apply at **25** similar consumer/employment demands (**100** for other cases), with a single initiation fee + process arbitrator + mandatory global mediation — major revisions effective **May 1, 2025**.
- Bellwether/batching provisions (stay all, try a subset) are a defense but **scrutinized**: multiple CA district courts found them unconscionable where they bind claimants to confidential unrelated outcomes or stack waits past a decade. Flag a homemade batching scheme as enforceability risk.
- Check: scope (which disputes), seat & rules (AAA/JAMS), fee-shifting, carve-outs for injunctive/IP relief, and the **delegation clause** (who decides arbitrability).

## Force majeure
- The #1 drafting error is failing to **carve out payment obligations** — without it, a party may argue FM excuses paying. Post-COVID market practice names **pandemic/epidemic/public-health emergency, government orders, and resulting supply-chain disruption** as enumerated events (a generic list may not reach them; some clauses read *ejusdem generis*).
- The #1 reason FM **claims fail** is a missed **notice window** (~10 days market, 5 aggressive) — courts forfeit the right. Confirm an affirmative **mitigation** duty and the threshold word: *impracticability* (~65% of negotiated deals) vs the harder *impossibility*.

## Notices, severability, entire-agreement
- **Notices:** missed proper notice forfeits rights; courts don't forgive technicality. Check **deemed-receipt** rules (email-when-sent vs business-hours; mail +3–5 days) and the strict trap where notice must reach **every** listed recipient (counsel, officer) — one missed copy voids the notice.
- **Severability:** distinguish a **savings** clause (bad term drops, rest survives) from a **reformation/blue-pencil** clause (court narrows to enforceable). Blue-pencil is jurisdictional — NC and others **void** an overbroad restraint entirely rather than rewrite it, and "parties cannot give a court power it lacks." For non-competes especially, savings ≠ reformation.
- **Entire-agreement ≠ anti-reliance.** An integration clause ("no other representations were made") does **not** bar an extra-contractual fraud claim. Only an affirmative **non-reliance** clause — the party "**is not relying** on any representation outside this agreement," stated from the **relying party's perspective** (*FdG Logistics*; *Abry Partners*; *Prairie Capital* — no magic words but language must be powerful) — defeats fraudulent-inducement at the pleading stage. And no clause lets a party disclaim liability for its **own** fraud; watch a fraud carve-out that silently reinstates what the disclaimer removed.

Go deeper: Glenn West's Weil "Glenn West Musings" series on anti-reliance and choice-of-law (privateequity.weil.com); AAA Mass Arbitration Supplementary Rules + 2025 Consumer/Employment rule revisions (adr.org/mass-arbitration).

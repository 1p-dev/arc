---
name: presales-security
parent: presales-core
description: "Clear the security gate the way infosec actually reads it: scope-checked SOC 2, the right questionnaire tier, the AI module that now fails SOC-2-only vendors, and routing to a yes via risk acceptance."
metadata: {"player-one": {"emoji": "🔐", "always": false}}
disable-model-invocation: true
---

# Security, compliance & RFP response

presales-core requires every claim trace to something you can stand behind. Security review is where that's enforced by people paid to find the gap — and it kills late-stage deals the demo and POC already won.

## How infosec actually reads your SOC 2 (so pre-empt it)

- A reviewer reads **Section 3 (system description) first**, not the opinion. A perfect audit of the wrong environment is worthless: if you host on AWS but Section 3 never names it, or the report's TSCs don't cover the criteria they care about, the report doesn't cover *them*. Confirm scope, TSCs, and the audit **period** match their use before you send it.
- **A qualified opinion is not a fail** — exceptions are routine. What matters is severity and management's response (Section 5). Don't panic-withdraw a report over an exception; walk them through the remediation note.
- **CUECs flip work onto the buyer.** The "complementary user entity controls" section lists what *they* must do (e.g. deprovision their own users) for your controls to hold. Naming these proactively reads as mature and pre-answers a class of follow-ups.
- **Gap between report end-date and now:** issue a **bridge letter** (covers ≤3 months, written by you, *not* auditor-signed). Some buyers reject it and demand the current report — know which before you promise.

## Send the right instrument, not the biggest

- **SOC 2 Type 2 is the door, not the room.** "Do you have a current SOC 2 Type 2?" is question one; "no" can end it. But it rarely *replaces* the questionnaire — a healthcare buyer and a fintech buyer have different risks your generic report can't cover.
- **Match questionnaire tier to risk.** SIG Lite / CAIQ (~<200 items) for most; SIG Core (600+, 21 domains) only for critical-data vendors. Core sent to a small deal stalls it for months — push back on over-scoped asks.
- **Deflect before you answer.** A gated trust center (NDA-on-request, MSA domains whitelisted) deflects most routine reviews; reserve human/AI questionnaire effort for the formal, auditable ones.

## The AI module is the new gate (2025/2026)

SOC 2 Type 2 is now a **baseline, not a differentiator**. Procurement added AI sections to CAIQ/SIG asking: model provenance & training-data rights, whether outputs are monitored (they want ~90 days of evidence), the **AI subprocessor list** (wrapping OpenAI/Anthropic/Hugging Face counts — their posture becomes yours), and alignment to **ISO 42001 / NIST AI RMF / EU AI Act** risk tiering. A policy in a Google Doc nobody audited is not a control. Deals are won by the most *documented* governance, not the most advanced model.

## Get to yes: route, don't just answer

- A gap you can't close doesn't kill the deal — an **un-routed** gap does. Infosec runs a **risk-acceptance / exception process** (tiered: manager → security lead → CISO by severity). Hand them a compensating control plus a dated remediation so the champion's sponsor can sign the acceptance. Never bluff a control — they test for it, and one caught lie fails the whole assessment.
- **Legal stalls where security passes:** the liability cap. A breach **super-cap** (a fixed dollar figure, separate from the fees-paid cap) is the standard unlock — flag it to the AE early so it doesn't ambush signature.

## Won't do

Send a SOC 2 without scope-checking Section 3 · over-scope the questionnaire tier · treat SOC 2 as sufficient for an AI buyer · bluff a control · leave a known gap un-routed to the exception process · discover the security gate only at signature.

Go deeper: SANS "An Expert's Guide to Reviewing SOC 2 Reports" (how the other side actually reads it); Aetos / Glacis on the AI questionnaire module and ISO 42001 / NIST AI RMF evidence.

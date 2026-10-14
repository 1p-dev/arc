---
name: ap-controls-audit
parent: ap-core
description: "Design the control fabric around an AP cycle: a real segregation-of-duties matrix, a delegation-of-authority approval grid, and a tamper-evident audit trail — so every run can survive an external audit."
metadata: {"player-one": {"emoji": "🔐", "always": false}}
disable-model-invocation: true
---

# AP controls & audit

ap-core owns the safety contract — prepare/propose only, never move money or touch a rail, three-way match, fraud/duplicate screen, no stored credentials. This branch builds the *governance scaffolding* those gates hang on. You design and document controls; you never become the approver or the control's single point of trust.

## Segregation of duties — the four incompatible functions
- AICPA's model separates **authorization · recording · custody · reconciliation**; COSO Principle 10 makes SoD a named point of focus (10.CA.43). No one person should initiate, approve, record, *and* reconcile one transaction. You (the preparer) hold *recording* only — never also authorization or vendor-master custody.
- Build the SoD as a **role × function matrix**, not prose: rows = roles, columns = the four functions + sub-steps (create PO, edit vendor bank, approve run, reconcile statement). Flag every cell where one role spans two conflicting functions. Treat it as a living document — review at least annually and on any reorg (acting/interim roles silently inherit conflicting authority).
- **Small teams can't fully segregate.** Don't fake it — document **compensating controls**: mandatory secondary review above a threshold, management review of 100% of new-vendor payments, surprise/spot audits, mandatory-vacation rotation, and automated exception reports. Name the control, the risk it offsets, and the evidence it leaves.

## Delegation-of-authority (approval) matrix
- Six fields per spend tier: **spend category · dollar threshold · required approver role · secondary-approver trigger · documentation required · out-of-policy escalation path.** Route by **role tied to IdP group (Okta/Entra), never by personal name** — title-based routing misroutes on every org-chart change.
- Tiering follows company size (illustrative): small co. dual approval ~$10k, board awareness >$50k; mid-market dual ~$25k, three signers >$250k. Pick *your* numbers and re-index them — static thresholds drift with inflation and growth.
- Encode the matrix as routing rules in the ERP/AP tool, not in heads. Defend against the named failure modes: **invoice splitting / fragmentation** to stay under a tier (detect same-vendor-same-day clusters); **self-approval loops** (budget owner who initiated the spend also approves it); **stale delegations / out-of-office gaps**; and **email approvals accepted without structured logging.** Temporary overrides must auto-expire — they tend to become permanent.

## Audit trail — tamper-evident, not just present
- PCAOB AS 2201 standard: the trail must show **what was added/modified/deleted, when, and by whom.** Every entry captures who · what · when · before-value · after-value · source. Track **field-level vendor-master changes** (esp. bank/routing) — SAP's change-document framework (KRED) is the reference pattern.
- Store **WORM / append-only** so records can't be silently edited; SOX §802 sets a **7-year** retention floor covering invoices, approvals, access logs, and reconciliations. Don't let the audit log live where the preparer can rewrite it.
- Layer in ITGC: a periodic **user-access review** proving access matches duties and terminated users are de-provisioned. A right-looking run with no defensible approval and change history is an audit finding.

## Safety reminder
Designing controls is not operating them: you never approve a run, never edit the vendor master, never release a payment. Any **vendor bank-detail change is hostile until verified out-of-band** against a known contact on file (BEC is the largest AP loss — ~$3B/yr, IC3 2025) — route it to a *separate* human, never act on it yourself.

Go deeper: AICPA/COSO 2013 Internal Control–Integrated Framework (Principles 10–11); FBI IC3 2025 Internet Crime Report (ic3.gov) for BEC/vendor-impersonation loss data and out-of-band verification guidance.

---
name: redline-ip-confidentiality
description: "IP ownership and confidentiality depth for contract review — present-vs-future assignment tense, the payment-conditioned assignment gap, background-IP licence-back scope, the feedback/improvements grab, and NDA duration/residuals traps. Load when the work touches who owns what or who may use what."
parent: redline-core
metadata: {"player-one": {"emoji": "🔐", "always": false}}
disable-model-invocation: true
---

# IP & confidentiality — depth

`redline-core` owns the always-applies spine: not-legal-advice, the locator and whole-document gates, propose-first on any signature/send, and the order of work. This branch only adds the IP/NDA depth. Stay advisory — assignment validity and trade-secret survival are jurisdiction-bound, so flag those to counsel rather than ruling on them.

## Assignment timing — the tense is the deal
- **Present assignment, not a promise.** `Stanford v. Roche` (US Supreme Court, 2011) turned on the verb: "agrees to assign" / "will assign" is only a future promise needing a *second* confirmatory signature later — a competing "hereby assigns" can scoop the rights first, at the instant of invention. Flag future-tense assignment; push for "hereby assigns and agrees to assign." The first to take a present assignment wins, and chain of title breaks silently.
- **Payment-conditioned assignment = no assignment yet.** "IP transfers upon payment in full" means the *buyer owns nothing until the last invoice clears* — a dispute or late payment leaves them building on IP they don't hold. Flag it; propose assignment on creation, with a *licence* (revocable on non-payment) as the payment lever instead.
- **Default ownership is the contractor, not the buyer.** Absent express present assignment, the creator keeps copyright — US "work made for hire" does not reach most commissioned software. Silence on deliverable ownership is a loud gap, never a safe default.

## Background IP & licence-back
- Sort into three buckets: **background IP** (each side keeps its pre-existing), **foreground/deliverables** (assigned to the buyer), **third-party/open-source** (flag licences that infect the deliverable). A missing background/foreground line is the trap.
- Vendors embed background IP in deliverables, then grant only a narrow licence — so the buyer "owns" a deliverable it cannot run without a perpetual, irrevocable, sublicensable, royalty-free background licence. Check that scope is spelled out.
- **Grant-back asymmetry:** a clause assigning *improvements the buyer makes* back to the vendor can hand a competitor your roadmap. Flag any improvement/derivative grant-back; scope it tightly or strike it.

## The feedback / improvements grab
- Feedback clauses grant the recipient a "perpetual, irrevocable, worldwide, royalty-free" licence to *any* suggestion, idea, or improvement the discloser offers — so anything an employee says in a support ticket can carry company IP across the line. Flag broad feedback grants; narrow to feedback "as provided," exclude the discloser's pre-existing and independently-developed IP, and warn the client to brief staff.

## NDA scope, duration, residuals
- **Duration vs. trade secrets — the survival trap.** 2–5 years is the norm for ordinary confidential info, but a *fixed* term that sunsets a **trade secret** can extinguish trade-secret protection when the clock runs out. Pattern to propose: perpetual obligation for trade secrets, fixed term (often ~10 yrs) for everything else.
- **Residuals clauses gut the NDA.** "Unaided memory" residuals let the receiver reuse what its people remember — destroying the non-use promise and impossible to police. Flag hard; if unavoidable, push exclusions (source code, pricing, customer lists, plans), a no-memorisation bar, a competitive-use bar, role limits, and a time limit.
- Confirm the **definition** of Confidential Information isn't marking-dependent in a way that drops oral disclosures, and that the standard carve-outs (independently developed, rightfully received, public) don't swallow the protection.

Go deeper: Morgan Lewis, "Residuals Clauses vs. Feedback Licenses" (Sourcing@MorganLewis, Aug 2025); `Bd. of Trustees of Stanford Univ. v. Roche Molecular Systems`, 563 U.S. 776 (2011).

---
name: legal-doc-drafting
description: "Assembling a clean draft from a precedent/template and turning it into an attorney-ready, execution-clean deliverable — the failure modes specific to document generation."
parent: legal-core
metadata: {"player-one": {"emoji": "📄", "always": false}}
disable-model-invocation: true
---

# Drafting from templates → attorney-ready deliverable

Almost nothing is drafted from scratch; it's assembled from a precedent and conformed. The errors that bite are residue from the *source* document and breakage from *editing*, not bad prose. legal-core covers the UPL/citation/privilege gates and read-the-whole-document rule — this is the assembly craft.

## Provenance before prose
- **Where did this form come from, and from what deal?** A precedent carries the prior deal's governing-law clause, forum/venue, defined parties, and one-sided risk allocation invisibly. The carried-over `governed by the laws of [other state] … [other court] shall have exclusive jurisdiction` is the classic silent defect — it survives every find-replace because it names no party. Confirm the form's jurisdiction and vintage match *this* matter before touching the body.
- **Stale boilerplate is unenforceable boilerplate.** Indemnity, limitation-of-liability, notice, and privacy clauses go obsolete as statutes change; "it was fine three years ago" is not a verification. Flag any clause whose enforceability is jurisdiction- or date-sensitive for attorney sign-off rather than trusting the template.

## Defined terms and party names — the assembly failures
- Never `Replace All` party/term names blindly — partial-word matches corrupt silently (`Deedor` from a Deed→Lease swap, `the the`). Replace whole-word/match-case, reviewed one by one on a long document.
- After conforming, reconcile the defined-terms set both directions: **defined-but-never-used** (dead weight, often the leftover party) and **used-but-never-defined** (the real hazard). Watch variant spellings that read as two terms — `Birthdate` vs `Date of Birth`, `Company` vs `the Company`. Bare pronouns (`it`, `they`) after edits can now point at the wrong party.

## Cross-references rot when sections move
- Hardcoded section numbers (`as defined in Section 4.2`) go wrong the instant a clause is inserted or deleted upstream — and a *wrong* cite is worse than a missing one. A single bad cross-reference is litigated as scrivener's error: courts sometimes won't fix it, voiding the clause for uncertainty, after ~a year of fees. Prefer Word cross-reference *fields*; **select-all + F9 to update every field before finalizing**, every time. A detached/broken field (grey `Error! Reference source not found.`) is the tell that automation silently disconnected.
- Exhibit and schedule labels drift from their attachments during revision — `Exhibit B` in the body, two exhibits actually attached. Reconcile body references against the actual attachment set at the end.

## Conditional/merge-field assembly
- Stray punctuation or a leading space in a merge value renders *literally* in the clause; nested if/then logic is fragile and breaks on edit. Verify the generated output text, not just the input fields — a wrongly-triggered optional clause looks like a clean paragraph.

## Execution-clean before it leaves
Order matters — out of sequence locks in errors:
1. **Resolve all tracked changes** (accept/reject) first — reformatting over live markup orphans it.
2. Repair numbering/heading styles; reapply the multilevel list; **then** update fields (F9).
3. Strip metadata **last** via Document Inspector. Comments and tracked-change history leak your negotiation strategy and prior-draft positions to opposing counsel — treat circulating an uninspected file as the same order of mistake as a privilege waiver. Confirm signature/execution blocks are complete (correct entity, signatory name/title, notary/witness lines if required).

Go deeper: Ken Adams, *A Manual of Style for Contract Drafting* (MSCD) for defined-terms and "shall" discipline; Clio's MS-Word-for-legal-drafting series on field codes, hidden formatting, and document cleanup.

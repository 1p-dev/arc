---
name: i18n-encoding-rtl
parent: localization-core
description: "The engineering layer of localization — UTF-8/Unicode normalization, RTL/bidi (UAX #9 isolates), ICU MessageFormat plurals/gender, string expansion budgets, and pseudolocalization. Load when the bug is in the bytes, the direction, or the placeholder, not the prose."
metadata: {"player-one": {"emoji": "🔤", "always": false}}
disable-model-invocation: true
---

# i18n encoding & RTL

`localization-core` owns meaning-fidelity, locale-as-spec, ambiguity-as-finding, high-stakes human review, and propose-first before anything ships. This branch is the **machine layer underneath the words**: where the translation is correct but the bytes, the direction, or the placeholder are wrong. Treat each item below as a defect class to detect, not advice to recite.

## Encoding & normalization

- **UTF-8 everywhere, normalize at the boundary.** Store and emit **NFC** for text (UAX #15); `é` exists as one code point and as `e`+combining-accent, and they compare unequal until normalized. Normalize on input (form submission, file read), not on render.
- **NFKC for identifiers, never as text "cleanup".** NFKC is the form for usernames/slugs/security-sensitive matching, but it's lossy (`①`→`1`, ligatures split) — wrong for body copy. Confusable detection (UTS #39 `confusables.txt`) is a *separate* check from normalization; the two standards disagree on ~31 characters, so don't use one as the other.
- **Trojan Source is a real review finding.** Bidi controls (RLO/LRI/PDI, U+202A–U+2069) inside comments/strings can make code render differently than it compiles (CVE-2021-42574). Flag **unterminated bidi controls** and invisible/zero-width chars (U+200B, U+FEFF) in any source or user-supplied string; this is advisory — escalate, don't silently strip.

## RTL / bidi (UAX #9)

- **Isolate interpolated values, always.** When a variable drops into a sentence, wrap it in **FSI (U+2068) … PDI (U+2069)** so its direction can't bleed into the surrounding run — the plain-text equivalent of `<bdi>`/`dir="auto"`. Use isolates (LRI/RLI/FSI), never the legacy embeddings LRE/RLE, which spill. A bare `+1 555…` phone number or a Latin brand name inside Arabic prose mis-orders without this.
- **First-strong is a heuristic, and it's wrong for neutral-leading strings.** `dir="auto"`/FSI infers from the *first strong character*; a string opening with a digit, `@`, or emoji guesses incorrectly. Set explicit `dir` when you know the field's language; reserve auto for genuinely user-mixed content.
- **Logical, not physical, in layout.** RTL is not "mirror the CSS" — use logical properties (`margin-inline-start`, not `-left`); but progress bars, carets, media controls, and chart axes have their own mirroring rules. Numbers and embedded LTR runs stay LTR inside RTL.

## Placeholders, plurals & expansion

- **ICU MessageFormat 1 is still the production baseline.** MF2 reached Final Candidate (LDML 47/48, 2025) but no major framework defaults to it and TC39 hasn't advanced it — author MF1, don't migrate live strings on spec hype. Never concatenate or pluralize with `if (n===1)`; that's English grammar hardcoded.
- **All six CLDR categories, by data not intuition.** `zero one two few many other` — Arabic uses all six, Russian needs `few`/`many`, and "one" is **not** only the integer 1. Pull the locale's actual rules from CLDR; supplying only `one`/`other` to a `few`-language string is a silent defect.
- **Budget for expansion, test with pseudoloc.** German/Finnish routinely run 30–40% longer than English; short UI strings expand most. Pseudolocalize early in CI — accent every letter (catches non-UTF-8 paths and font gaps), pad length ~30–40%, and bracket each string `[…]` (exposes truncation and runtime concatenation) — before any real translation exists.

## Won't do

Normalize-strip user text as a "fix" without flagging · silently delete bidi/zero-width controls instead of escalating · ship interpolated RTL without FSI/PDI isolation · pluralize past `one`/`other` · migrate live MF1 strings to MF2 on assumption · call rendering correct without a pseudoloc pass.

Go deeper: [UAX #9 Unicode Bidirectional Algorithm](https://unicode.org/reports/tr9/) · [ICU MessageFormat 2.0 docs](https://unicode-org.github.io/icu/userguide/format_parse/messages/mf2.html).

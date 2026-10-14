---
name: locale-conventions
description: Format dates, numbers, units, currency, personal names, addresses, and sort order to the target locale's CLDR data — never English defaults, never a hand-built format string — keyed off the full BCP 47 tag.
parent: localization-core
metadata: {"player-one":{"emoji":"📅","always":false}}
disable-model-invocation: true
---

# Locale conventions (CLDR)

localization-core owns the method, the meaning-first gates, and the safety posture — including its "locale is the spec" rule and propose-first before anything ships. This branch is that spec in depth. Source of truth is the **Unicode CLDR** (v48, Oct 2025; ICU 78 / Unicode 17 ship it) — the same data behind every OS, browser `Intl`, and ICU stack. The locale is a **BCP 47** tag with subtags that *change the answer*: `pt-BR`≠`pt-PT`, `es-MX`≠`es-ES`, `-u-` extensions (`de-DE-u-ca-buddhist`, `…-nu-arab`, `…-co-phonebk`) override calendar/numbering/collation. Never key formatting off language alone.

## Don't build the string — ask CLDR for it

Every item below is *data keyed by tag+type*, not text. Pull from a CLDR/ICU formatter (`Intl.*`, ICU4X 2.0's semantic skeletons, `ex_cldr`); never assemble `dd/mm/yyyy` by hand or bake a format into a translatable string. The CJK gotcha: a hand-built date is wrong even before translation.

- **Dates/times** — request a *skeleton* (`yMMMd`), not a pattern; CLDR fills field order, separators, month/day names (which inflect: standalone vs in-context), first-day-of-week, and 12h/24h. Non-Gregorian calendars (Japanese era, Hijri, Buddhist, ROC/Minguo) and their eras are CLDR data, selected via `-u-ca-`.
- **Numbers** — decimal/grouping separators flip (`1,234.56` en · `1.234,56` de · `1 234,56` fr with U+202F narrow no-break space) and grouping size varies (Indian 2-then-3: `12,34,567`). Also: native digit shaping (`-nu-arab`, `-nu-deva`), and compact forms ("1M" vs Japanese 万/億 at 4-digit, not 3-digit, breaks).
- **Currency** — symbol, position, spacing, and *fraction digits* are split: position/spacing follow the **locale**, decimal count follows the **currency** (JPY/KRW 0, most 2, BHD/KWD 3) — `Intl.NumberFormat` reads `style:"currency"` for both. Use accounting form for negatives where the locale expects parentheses.

## Units: region + usage, not just metric vs imperial

CLDR **unit preferences** are keyed by region *and a usage category* — `road`, `person-height`, `rainfall`, `vehicle-fuel`, `blood-glucose`, `floor` — so one country mixes systems. UK road distance is miles/yards but person-height is foot/inch and body-mass is **stone**; US rainfall is inches but Brazil's is centimetres; fuel economy is mpg (US), L/100km (most), or L/km (Brazil). Convert through the usage key and **state whether you converted the value or merely relabelled the unit** — and flag it for review when the number is consequential (dosage, dimensions, legal limits) rather than asserting the conversion as authoritative.

## Personal names: structure, via TR35 Part 8

Names are objects with fields (given, given2/patronymic, surname, surname2, surname-prefix "van/de", title, generation, credentials), formatted by four orthogonal CLDR axes: **order** (givenFirst / surnameFirst / sorting), **length**, **usage** (referring / addressing / monogram), **formality**. CJK/Hungarian are surname-first; Spanish/Portuguese carry two surnames; many cultures are mononymic. Non-obvious: CLDR derives a *name locale from the name's own script* and switches formatters when it mismatches the UI locale (a Japanese formatter renders "Albert Einstein" with a middle-dot via `foreignSpaceReplacement`). Never assume a given/family split, auto-Latinise, or reorder; initials/monograms ("J.R.R.", "LBJ") are per-grapheme and locale-aware.

## Addresses & collation

Address **field set and order** are locale-bound (postcode before vs after city; prefecture/oblast/state; building-before-street and largest-to-smallest in JP/CN) — don't coerce other locales into a US form. Sorting is **locale-tailored collation**, never byte/codepoint order: ICU/CLDR layer per-language tailorings over the **DUCET** (aligned with ISO 14651) — German `ä` sorts with `a` (phonebook vs dictionary differ via `-co-`), Swedish `ä` after `z`, CJK by stroke/pinyin/reading. Normalise (NFC) before comparing or "identical" strings won't match.

Go deeper: **UTS #35 LDML** (the CLDR spec — Part 4 numbers, Part 8 person names) at unicode.org/reports/tr35, and the **CLDR unit-preferences chart** at unicode.org/cldr/charts.

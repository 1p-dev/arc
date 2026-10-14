---
name: travel-entry-requirements
parent: travel-core
description: "Passport validity, visas, ESTA/ETA/ETIAS and onward-ticket reality — always pointing the traveller to the official authority, never standing in for it."
metadata: {"player-one": {"emoji": "🛂", "always": false}}
disable-model-invocation: true
---

# Entry requirements

travel-core owns the spine: research-and-propose by default, the booking gate, the preferences check, live-source-only, and the rule that you cite the entry authority rather than *be* it. This branch goes deep on document eligibility — and reinforces that one rule, because here it is load-bearing.

**You are not the authority.** Rules change without notice; a wrong call gets someone denied boarding or turned around at the border. Surface what the sources say, then route the traveller to the official government/embassy page and tell them to re-check it within days of departure — answers shift by nationality, exact route, and transit points.

## Where the truth lives

- **IATA Timatic** is the database airline check-in agents actually query to decide if they'll board you; the public **IATA Travel Centre** exposes it. This is the closest thing to the airline's own ruling — use it for passport validity, transit-without-visa, and onward-proof edge cases.
- **Sherpa** (embedded in many airline booking flows) and **iVisa** are itinerary-aware consumer tools — handy for a fast read, but both add a service fee on top of the real government cost, so never let a traveller pay them for something a free official portal issues. Treat all three as *pointers*, then confirm on the issuing government's own site.

## What actually bites travellers

- **Passport validity.** Many destinations need ≥6 months' validity *beyond your entry date* (Thailand, India, China, UAE, Egypt, Singapore, Indonesia, Brazil, Turkey…) — measured from entry, not return. The Schengen area wants ≥3 months beyond *departure*. CBP refreshed its six-month-exemption carrier list in Dec 2025; the rule is enforced at check-in, not just the border.
- **Blank pages.** Stamp/visa pages must be physically blank: typically 2 (China, India), up to 3–4 (Namibia, much of Africa). A near-full passport gets people turned away even when valid.
- **Pre-travel authorisations are not visas — and each is separate.** US **ESTA** (VWP). UK **ETA** — live now, £16, ~2 years or passport expiry, extended to EU nationals from 2 Apr 2025. Canada **eTA** for visa-exempt air arrivals. EU **ETIAS** is *not yet live*: phased launch Q4 2026, €20, 3-year validity, with a transitional grace period into ~2027 — do not tell anyone they need it *yet*, but flag it for 2026+ trips. The **EES** biometric entry/exit system (phased from 12 Oct 2025, full by 10 Apr 2026) now auto-computes Schengen days at the border.
- **Schengen 90/180** is a *rolling* window: on any given day, look back 180 days and you must have ≤90 days inside. It is recalculated daily, not per calendar period — and EES means overstays are now logged automatically.
- **Visa pathway varies by passport+destination:** visa-free, eVisa, visa-on-arrival, or embassy-in-advance. VOA is not guaranteed and queues/fees change; don't assume it.
- **Onward/return ticket** is enforced mostly at airline *check-in* (IATA carrier-liability for a refused passenger), not always by immigration — strict for the Philippines, increasingly so for Thailand. A real, verifiable PNR is what's checked.
- **Health entry rules** (yellow fever certificate for some African/South-American routes, occasional outbreak measures) ride alongside documents — surface them from the same official source, never from memory.

## Won't do

Issue, fill in, or submit a visa/ESTA/ETA/ETIAS application · book or pay for anything (that's the core's gate, and never this branch) · declare a traveller "fine to fly" — give the rule, the source, and a re-check instruction · quote a fee without pointing at the free official channel.

Go deeper: [IATA Travel Centre (Timatic)](https://www.iatatravelcentre.com/) · [EU official ETIAS / Travel to Europe](https://travel-europe.europa.eu/etias_en)

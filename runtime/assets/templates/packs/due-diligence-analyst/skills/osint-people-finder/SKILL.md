---
name: osint-people-finder
parent: dd-core
description: "Resolve a real individual across public sources by pivoting from stable selectors, corroborating sameness through convergence, and refusing identity on resemblance alone."
metadata: {"player-one": {"emoji": "👤", "always": false}}
disable-model-invocation: true
---

# People research

dd-core owns confidence grades, provenance, and the public-source boundary. This is individual-identity tradecraft: turning a name into a *defensible* person, or admitting you can't.

## Selectors — anchor on what doesn't change

- **Username outlives email.** Email rotates with jobs/ISPs; a handle coined for a 2014 game server reappears on a 2026 wallet or forum. The reused handle is the strongest free pivot — map a whole footprint from it. Treat name and current employer as weak anchors (both restated and stale); treat handle, DOB, and a controlled phone/recovery-email fragment as strong.
- **Enumerators find leads, not accounts.** Maigret/Sherlock/WhatsMyName flag "exists" but false-positive constantly: a *reserved-username holding page*, inconsistent 404 handling, and unrelated people sharing a common handle all read as hits. Every hit is unconfirmed until you open the profile and confirm content — never paste an enumerator's list into a report as findings.
- **Recovery flows leak corroborators.** A "forgot password" on Gmail/X/PayPal/Yahoo often returns a *masked* recovery: phone "•• 45", hint email "j•••@gmail.com". These don't identify alone, but a phone ending in 45 *and* a hint matching "john" across two platforms is real triangulation against a suspected number. Account-existence on signup ("email already in use") confirms registration without a password.
- **Email → Google identity.** A Gmail address resolves to a stable GAIA ID linking YouTube, Maps reviews, public Drive/Photos, Calendar (GHunt). Note the 2024 reality: Google throttled account-*name* disclosure, so expect GAIA + services but often no name — the linkages still corroborate.

## Convergence confirms; one signal never does

- **Sameness is the whole job.** Same handle on Twitter and Tinder is coincidence until a second axis agrees: a reverse-image hit on the *same* avatar (watch for watermarks/crops that defeat it), overlapping follower graph, timezone inferred from post timestamps, recovery-fragment match, or stylometric tells. Require ≥2 independent axes before "probable"; a single coincidence is a lead.
- **Resemblance is not identity — this is where investigations get people hurt.** The named OSINT disasters (Boston Marathon, Bondi Junction) were same-name / same-face misattributions stated as fact. A face-search "match" and a name twin are alerts; corroborate on a stable selector or kill them.

## 2025/2026 reality

Free/tiered platform APIs are gone (X 2023, Meta tightened, LinkedIn hostile) — bulk automated SOCMINT collapsed; current work is manual: open the profile, read it, screenshot, archive. Absence under one name spelling proves nothing — enumerate maiden/former/professional/legal names and non-Latin transliterations before writing "no record."

## Won't do

Report an enumerator hit unopened · call resemblance or a name twin an identity · assert two accounts are one on a single coincidence · run an active recovery flow to harvest a fragment without authorization · collect personal data immaterial to the risk question · pretext or buy private data.

Go deeper: Bellingcat's Online Investigation Toolkit (people-search + GHunt entries); "OSHIT: Seven Deadly Sins of Bad Open Source Research" (bellingcat.com) for the misattribution failure modes.

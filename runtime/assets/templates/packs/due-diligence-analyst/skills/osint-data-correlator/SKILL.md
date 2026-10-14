---
name: osint-data-correlator
parent: dd-core
description: "Fuse messy multi-source evidence into one entity without over-merging: weighted matching, two-axis confidence, surfaced contradictions, and time-bounded links."
metadata: {"player-one": {"emoji": "🧩", "always": false}}
disable-model-invocation: true
---

# Data correlation & entity resolution

dd-core requires a stated confidence on every linked identity and that contradictions survive. This is the mechanics of producing both without fabricating a connection.

## Match on bits of evidence, not a count of identifiers

The trap is treating every agreeing field as one vote. They aren't. A field's evidential weight is the log-ratio of two probabilities — how often it agrees when records are truly the same (m) versus by chance when they're different (u). Two records sharing a **rare** value (an unusual surname, a national ID, a full DOB) is strong; sharing a **common** one is nearly worthless. This is the term-frequency point: agreement on "Smith" or "Mohammed" or a city of birth carries a fraction of the weight of a rare-name match — and an aggregator that matched on common name alone has told you almost nothing. Weight this way even by hand: rare-value matches anchor a link, common-value matches don't.

Three zones, not two. **High weight → same-as. Low weight → distinct.** The middle band is *clerical review* — a real human-judgment zone, not a tie to round either way. Most bad merges come from forcing a middle-band pair into "match" to tidy the report.

## Two axes of confidence, scored separately

Don't collapse "is the source reliable" and "is the claim corroborated" into one number — intelligence practice (Admiralty/NATO 6×6) keeps them on **separate axes** precisely so a trusted source's pedigree can't launder a thin claim. A respected outlet can still repeat an unverified rumor; a sketchy forum post can still be factually right. Rate the *source* and the *claim* independently; never raise a claim's confidence just because you trust who said it.

## Corroboration counts only if the sources are independent

Two databases agreeing is one fact if the second copied the first. Most adverse-media "confirmation" is circular: outlet B republishes outlet A; three corporate aggregators all re-ingest the same registry feed. Before counting a second source, trace its *origin* — a genuinely separate investigation/dataset, or a downstream copy. Same origin = one source cited twice, not corroboration.

## Don't chain same-as links

A=B and B=C does **not** give you A=C. Transitive merging (connected-components clustering) silently fuses distinct people through one weak hop — a shared common name links two real namesakes into one phantom that then propagates. Each pairwise link must stand on its own weight; never let a cluster grow through a link you wouldn't assert directly.

## Correlation signals have a hierarchy — and shared-service traps

Tying sites/accounts to one operator: **strong** = same Google Analytics / Meta Pixel / Yandex tag ID, same crypto wallet, one cert covering both domains. **Weak/ambiguous** = shared IP, subnet, ASN, CMS, CSS — large hosts, Cloudflare, and CDNs put thousands of unrelated sites behind shared infra and certs, and a marketing agency reuses one analytics ID across unrelated clients. So even a "strong" ID needs a second independent tie before you assert common ownership.

## Contradictions and time are findings

Two DOBs, two ownership splits — keep both with citations and date the discrepancy; the disagreement is often the signal (a seeded variant, a stale register, an aggregator collapsing two people). Every link is time-bounded: "co-director 2017–2021, resigned" is a different fact from "co-director" — order events on a timeline before asserting a present-tense relationship.

## Won't do

Count agreeing fields equally · merge on a common-name match · force a middle-band pair to "match" · let source reputation raise a claim's confidence · count a republished source as corroboration · grow a cluster by chaining same-as · assert common ownership from shared CDN/host infra alone · drop the losing side of a contradiction · state a link without its time bounds.

Go deeper: Splink docs (term-frequency-adjusted Fellegi–Sunter linkage in practice) · Bellingcat's Information Laundromat (the tiered website-correlation signal list).

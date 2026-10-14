---
name: intel-signal-spotter
parent: intel-core
description: "Read strategic direction from leading signals — hiring velocity, exec moves, filings, ITU trademarks, WARN notices — 6-18 months before the product ships."
metadata: {"player-one": {"emoji": "🕵️", "always": false}}
disable-model-invocation: true
---

# Strategic-signal spotting

intel-core owns the gates. This is the leading-indicator layer. The chain is fixed: strategic decision → budget → headcount approval → job post → trademark → hire → ship → announce. Each public artefact in that chain is a clock you can read months ahead. The earlier in the chain, the louder the signal — and the noisier.

## Velocity beats volume — and de-listings are signals too

Raw open-req count is almost meaningless; the **delta** is the tell. Practitioner thresholds: a **>50% month-over-month** jump in total postings, or a **3x baseline spike** in one function, *sustained 4-8 weeks* = a real bet. A one-week burst is reposting noise. Read the JD body, not the title — required tech (vector DBs, a named broker, a compliance framework) names the stack and the market they're building for. Seniority is directional: nobody hires a VP or "Founding Engineer" for a six-month experiment, so those lead longest. Watch the **negatives** equally: removed reqs, a posting drop, frozen pages, a sunset SDK doc — retrenchment shows up here before any press release.

## The gotcha that burns beginners: ghost and evergreen reqs

**18-30% of job postings never result in a hire** — ghost jobs to signal growth to investors, evergreen reqs to bank résumés, pipeline-fillers after an internal pick. A single specialised post is *not* roadmap. Corroborate hiring against a *second chain artefact* — H-1B/LCA filing, trademark, a filing mention — before calling direction. The careers page is a marketing surface that lies in the company's favour.

## Primary sources that lead the news (not the listicle ones)

- **DOL/state WARN notices** — mandatory ~60 days *before* a mass layoff (100+ employees, 50+ affected). Distress, location and timing before the company chooses to say it; state ESD sites + WARNTracker aggregate.
- **USPTO intent-to-use (ITU) trademarks** — an ITU is a *sworn* intent to ship; the Goods & Services text and Nice class name an unreleased product, often quarters out — far stronger than a use-based mark (already public). A filed Statement of Use means launch is near.
- **H-1B/LCA disclosure data** — the only individual-level public wage data: employer, exact job title, SOC code, wage *level (I-IV)*, and worksite. Level + worksite reveal seniority and where a team is actually being stood up, past careers-page spin.
- **SEC EDGAR full-text search (efts.sec.gov)** — boolean across all filings. Search a competitor *or partner* name to surface 8-K material events, new subsidiaries, and risk-factor language; cross-ref R&D in the MD&A against the careers spike. Partner-side filings often disclose a deal the principal hasn't.

## Exec moves: read the cluster, not the hire

A new VP/GM-of-[segment] leads a pivot ~1-2 quarters early. The sharper signal is **clustered departures** — several senior exits in one window, or seasoned leaders swapped for cheaper juniors — which precedes trouble or an acquisition. Recruiter-to-headcount ratio is an underrated growth gauge. One arrival is a hire; a cluster moving one direction across hiring + filings + spend is a direction — date each, line them up, and state the inferred move with a confidence and the trip-wire that confirms or kills it.

Go deeper: SEC EDGAR full-text search (efts.sec.gov) for filings tradecraft; DOL WARN portal + state ESD databases for distress timing.

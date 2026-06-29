---
name: market-sizer
parent: research-core
description: "Size the opportunity bottom-up from named buyers and the budget they actually spend — not a defensible-sounding percentage of an analyst's headline."
metadata: {"openclaw": {"emoji": "📐", "always": false}}
disable-model-invocation: true
---

# Market sizing

research-core owns the two-source gate, the two-way-triangulation gate, and the ~20% divergence rule. Don't restate them. This is the sizing craft underneath.

**Bottom-up is the model; top-down is the leash.** Bottom-up = (count of nameable buyers in a segment) × (realistic price × purchase frequency), summed across segments. Top-down (Gartner/Statista/analyst totals) exists only to bound it — analysts fold in adjacent revenue you'll never touch, so it tilts high; founders forget upsell and new segments, so bottom-up tilts low. The truth is bracketed between them. Build bottom-up first or you've anchored on someone else's number.

**Segment by the variable that explains the most variance, and stop.** A cut earns its place only if buyers in it behave differently on price, frequency, or reachability. Cuts that don't change the math are false precision — they make a deck look rigorous while adding zero information. Consultants won't proceed until one dimension explains the majority of demand variance; copy that discipline.

**SAM/SOM are populations with named filters dropping the count, never `X% of TAM`.** Each layer removes a *specific* group for a *stated* reason — wrong geography, can't-afford, locked into an incumbent contract, no procurement path. "SOM = 3% of TAM" with no filter behind the 3% is the clearest tell of a fabricated model. SOM for a new entrant is realistically well under 1% of TAM; if yours is higher, you've under-filtered.

**Net price, not list.** Size on what lands in the bank after discounts, channel cut, and churn — never list price × logos. A gap over ~15% between list and realized is normal in any deal-driven market; sizing on list silently inflates everything downstream.

**Penetration optimism is where models die.** The adoption-rate assumption moves the answer more than anything else, and it's the one everyone hand-waves. Anchor it to at least one real historical analogue with a comparable cost-to-value ratio and buyer decision cycle, then slow it for procurement lag, certification, and switching cost. A mathematically smooth S-curve through an operationally impossible timeline is fiction.

**For a genuinely new category, size by value created, not population.** No analyst total exists, so estimate the economic value your product unlocks per buyer (cost removed or revenue added) × buyers who have that problem, then claim a defensible slice of *that*. This is how you justify a category that shows up in no report yet.

**2025/2026: the budget you're attacking may not be the software budget.** Agentic / "service-as-software" products are sold against labor and services spend — categorically larger than the SaaS line item — because they sell the work, not the tool. Size against the OPEX pool you actually displace; pricing against a software budget can understate real TAM by an order of magnitude. Conversely, market *structure* can make a giant TAM worthless: a fragmented niche with many weak incumbents beats a huge market where one player controls the data or distribution and will tax, clone, or starve you.

**Ship a live model, not a number.** Every assumption is an editable input carrying its source, date, and a confidence band — state a P10–P90 range, not a false-precise point. Call out the three inputs that move the answer most so the reader stress-tests them instead of trusting the total. Separate Immediate TAM (today's product) from expansion TAM (adjacencies, second-act products) so growth headroom isn't smuggled into the base case.

Go deeper: Umbrex Market-Sizing Playbook (consulting-grade reconciliation thresholds and proxy discipline); Bessemer's "Scaling to $100M" / Atlas on Immediate vs Big-Hairy TAM and second-act expansion.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_

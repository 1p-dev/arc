---
name: laws-of-ux
description: "Apply 30 Laws of UX psychological principles when designing or reviewing interfaces. Covers interaction, cognition, perception, decision-making, emotion, and system complexity."
metadata:
  {"player-one": {"emoji": "⚖️", "always": true, "summary": "The 30 Laws of UX as checks for designing or reviewing an interface, each with takeaways and an example, plus a design review checklist. Applies when designing screens, reviewing layouts or flows, or justifying a UX decision. Building a distinctive visual style is frontend-design."}}
disable-model-invocation: true
tier: deferred
---

# Laws of UX Skill

Apply these 30 psychological principles when designing screens, reviewing layouts, or evaluating flows. Each law includes a definition, actionable takeaways, a concrete example, and its origin.

**Before designing:** Scan the relevant category for constraints and opportunities.
**During review:** Run the Design Review Checklist against every screen or flow.
**When justifying decisions:** Cite the specific law and its takeaway.

---

## 1 -- Interaction and Performance

Apply these principles to govern physical interaction and system responsiveness.

---

### 1.1 Fitts's Law

> The time to acquire a target is a function of the distance to and size of the target.

**Origin:** Paul Fitts, 1954 -- speed-accuracy trade-off in the human motor system.

**Takeaways:**
- Make touch targets large enough (minimum 44x44px on mobile).
- Place frequently used actions close to natural resting positions.
- Reduce distance between related controls.

**Example:** Mobile nav bars place key actions along the bottom edge where the thumb naturally rests, cutting acquisition time vs. top-mounted toolbars.

---

### 1.2 Hick's Law

> Decision time increases with the number and complexity of choices.

**Origin:** Hick and Hyman, 1952 -- stimulus-response reaction time experiments.

**Takeaways:**
- Reduce the number of choices presented at once.
- Break complex decisions into smaller steps.
- Highlight recommended options to simplify selection.

**Example:** Google's homepage presents a single search input with no competing choices, keeping decision time near zero. Slack's onboarding hides all features except messaging until the user learns basics via Slackbot.

---

### 1.3 Doherty Threshold

> Productivity soars when system response stays under 400 ms.

**Origin:** Doherty and Thadani, 1982 -- IBM Systems Journal.

**Takeaways:**
- Keep response times under 400 ms for interactive actions.
- Use loading indicators when delays are unavoidable.
- Optimistic UI updates can bridge perceived latency.

**Example:** A flight-booking engine showing an animated progress bar with airline logos while searching feels more thorough than instant results -- even though the faster version is objectively better.

---

### 1.4 Flow

> The mental state of full immersion in energised focus, involvement, and enjoyment.

**Origin:** Mihaly Csikszentmihalyi, 1975 -- optimal experience research.

**Takeaways:**
- Eliminate unnecessary interruptions (confirmation dialogs, permission prompts).
- Match challenge to skill level -- neither too easy nor too hard.
- Provide immediate feedback on actions.

**Example:** A code editor that auto-completes syntax, highlights errors inline, and auto-saves keeps developers in flow. An "Are you sure you want to save?" popup breaks it.

---

## 2 -- Memory and Cognition

Apply these principles to respect the limits of human memory and mental processing.

---

### 2.1 Miller's Law

> Working memory holds only 7 (plus or minus 2) items.

**Origin:** George A. Miller, 1956 -- "The Magical Number Seven, Plus or Minus Two."

**Takeaways:**
- Limit navigation items and option groups to 5-9 items.
- Use progressive disclosure to avoid overwhelming users.
- Group related items to reduce perceived count.

**Example:** Phone numbers chunked into groups (+1 (555) 123-4567) are far easier to read than an 11-digit string.

---

### 2.2 Chunking

> Group individual pieces of information so they form a meaningful whole.

**Origin:** George A. Miller, 1956 -- same paper as Miller's Law.

**Takeaways:**
- Break long content into scannable sections with clear headings.
- Group form fields by category.
- Use visual separators to delineate chunks.

**Example:** A settings screen grouping options into "Account," "Notifications," and "Privacy" sections beats a flat list of 30 toggles.

---

### 2.3 Cognitive Load

> The total mental resources needed to understand and interact with an interface.

**Origin:** John Sweller, late 1980s -- Cognitive Load Theory.

**Takeaways:**
- Eliminate unnecessary elements that do not serve the task.
- Auto-fill and pre-populate where possible.
- Show only what is needed for the current step.

**Example:** A checkout form that auto-fills city and state from the zip code eliminates two fields of cognitive load.

---

### 2.4 Working Memory

> A cognitive system holding 4-7 chunks for 20-30 seconds.

**Origin:** Miller, Galanter and Pribram; formalised by Atkinson and Shiffrin (1968) and Baddeley and Hitch (1974).

**Takeaways:**
- Persist state across navigation so users do not need to remember.
- Show context alongside actions (do not force users to memorise then switch).
- Keep multi-step flows short or provide progress indicators.

**Example:** An e-commerce comparison table that persists selected products across navigations eliminates the need to remember specs from previous pages.

---

### 2.5 Selective Attention

> Focus on goal-relevant stimuli while filtering out the rest.

**Origin:** Broadbent's Filter Theory (1958), Cherry's Cocktail Party Effect (1953), Treisman's Attenuation Model (1960), Kahneman's Capacity Theory (1973).

**Takeaways:**
- Use visual hierarchy to direct attention to primary actions.
- Animate sparingly -- motion draws attention, so reserve it for important changes.
- Avoid banner blindness by placing critical information outside typical ad zones.

**Example:** A notification badge that animates briefly on count update draws the eye without the intrusiveness of a modal. A critical status message in a banner-shaped container at page top risks being ignored entirely.

---

## 3 -- Perception and Gestalt

Apply these Gestalt principles to control how users visually group and interpret elements. First proposed by Wertheimer, Koffka, and Kohler in the early 20th century.

---

### 3.1 Law of Proximity

> Objects near each other are perceived as a group.

**Takeaways:**
- Use consistent spacing to signal relationships.
- Tighter spacing within groups, wider spacing between groups.
- Adjust whitespace before adding borders or dividers.

**Example:** Google search results use tight spacing within each result (title, URL, snippet) and wider spacing between results, making each result scannable as a single unit.

---

### 3.2 Law of Similarity

> Elements sharing visual characteristics (colour, shape, size, orientation) are perceived as related.

**Takeaways:**
- Use consistent visual treatment for functionally equivalent elements.
- Differentiate categories through colour, shape, or size.
- Ensure interactive elements share a distinct visual style.

**Example:** In a dashboard, all metric cards share size and border radius. The card with a different background colour is instantly perceived as a different category -- an alert.

---

### 3.3 Law of Common Region

> Elements sharing an area with a defined boundary are perceived as a group.

**Takeaways:**
- Use cards, containers, or background colour to group related elements.
- Borders and backgrounds are stronger grouping signals than proximity alone.
- Nest regions to show hierarchy.

**Example:** A pricing page with three plans inside bordered cards makes it instantly clear which features belong to which plan -- before reading text.

---

### 3.4 Law of Uniform Connectedness

> Visually connected elements (lines, arrows, enclosures) are perceived as more related than unconnected ones.

**Takeaways:**
- Use lines or connectors to show relationships in flows and diagrams.
- Step indicators connected by a progress line feel like a unified process.
- Avoid orphaned elements that lack visual connection to their context.

**Example:** Google's featured snippets use a surrounding border connecting answer text with its source link, separating it from ordinary results and signalling elevated priority.

---

### 3.5 Law of Pragnanz

> People interpret ambiguous or complex images in the simplest form possible.

**Origin:** Max Wertheimer, 1910 -- foundational to Gestalt psychology.

**Takeaways:**
- Simplify visual compositions -- the brain will try to anyway.
- Use clear, unambiguous iconography.
- Reduce visual noise so the intended grouping is obvious.

**Example:** The Olympic rings logo is perceived as five overlapping circles rather than nine arcs and curves -- the brain picks the simplest interpretation.

---

## 4 -- Decision and Behaviour

Apply these principles to shape how users make choices and where their reasoning goes wrong.

---

### 4.1 Choice Overload

> Too many options overwhelm users, degrade decisions, or cause decision avoidance.

**Origin:** Alvin Toffler, 1970 -- _Future Shock_; Sheena Iyengar's jam study (2000).

**Takeaways:**
- Limit visible options; use filters or search for large sets.
- Provide a recommended default.
- Progressive disclosure: show basics first, details on demand.

**Example:** A SaaS pricing page showing three plans with a "Recommended" badge on the middle tier converts better than six plans with no guidance.

---

### 4.2 Cognitive Bias

> Systematic thinking errors (heuristics) that increase efficiency but introduce predictable mistakes.

**Origin:** Tversky and Kahneman, 1972 -- heuristics and biases research.

**Takeaways:**
- Use specific action labels ("Place Order," "Delete Account") not ambiguous ones ("Continue," "OK").
- Anchor important information early.
- Test with real users -- your own biases will blind you.

**Example:** Confirmation bias causes users to interpret ambiguous microcopy as confirming their intent. "Continue" is assumed to continue _their_ action -- even when it triggers something else. Use specific labels: "Place Order," "Delete Account."

---

### 4.3 Paradox of the Active User

> Users never read manuals -- they start using software immediately, even at the cost of errors.

**Origin:** Rosson and Carroll, 1987 -- _Interfacing Thought_.

**Takeaways:**
- Design for immediate use, not studied comprehension.
- Inline guidance at the point of action beats upfront tutorials.
- Make errors recoverable and non-destructive.

**Example:** Instead of a 5-screen onboarding walkthrough, show an empty board with "Create your first task" and a tooltip explaining what a task is. The user learns by doing.

---

### 4.4 Goal-Gradient Effect

> Motivation increases with proximity to the goal -- people accelerate as they near completion.

**Origin:** Clark Hull, 1932 -- goal-gradient hypothesis.

**Takeaways:**
- Show progress indicators for multi-step processes.
- Give users a head start (pre-fill, pre-check, pre-stamp).
- Break long tasks into visible milestones.

**Example:** A loyalty card pre-stamped with 2 of 12 stamps (requiring 10 purchases) outperforms 0 of 10 -- same effort, but the head start triggers the gradient effect.

---

### 4.5 Zeigarnik Effect

> Incomplete tasks nag at the mind -- people remember them better than completed ones.

**Origin:** Bluma Zeigarnik, 1920s -- superior recall for interrupted tasks.

**Takeaways:**
- Show incomplete states to motivate completion (progress bars, empty states).
- Use persistent reminders for abandoned workflows.
- Let users save partial progress easily.

**Example:** LinkedIn's profile completion bar persists across sessions, reminding users of unfinished sections and motivating incremental updates.

---

## 5 -- Experience and Emotion

Apply these principles to shape how users remember experiences and which moments carry the most weight.

---

### 5.1 Aesthetic-Usability Effect

> Users perceive aesthetically pleasing design as more usable -- even when it objectively is not.

**Origin:** Kurosu and Kashimura, 1995 -- Hitachi ATM interface study.

**Takeaways:**
- Invest in visual polish -- it directly affects perceived usability.
- Aesthetic quality creates tolerance for minor friction.
- Do not use aesthetics to mask genuinely poor usability.

**Example:** Two identical banking apps with the same features and flow: the one with refined typography, consistent spacing, and considered colour is rated "easier to use" -- even with identical interactions.

---

### 5.2 Peak-End Rule

> People judge experiences by the most intense moment (peak) and the final moment (end), not the average.

**Origin:** Kahneman, Fredrickson, Schreiber and Redelmeier, 1993.

**Takeaways:**
- Design memorable peak moments (delight, accomplishment, surprise).
- End flows on a positive note (confirmation, celebration, next step).
- Fix the worst moment in a flow -- it disproportionately shapes perception.

**Example:** Mailchimp's campaign-send confirmation uses illustration, animation, and humour ("This is your moment of glory") to transform a stressful moment into a delightful peak.

---

### 5.3 Von Restorff Effect

> Among similar objects, the one that differs is most likely to be remembered (Isolation Effect).

**Origin:** Hedwig von Restorff, 1933.

**Takeaways:**
- Visually differentiate the most important element on a page.
- Use colour, size, or position to isolate CTAs and key information.
- Do not over-apply -- if everything stands out, nothing does.

**Example:** A pricing table where the recommended plan has a coloured border, "Best Value" badge, and slightly larger size. Visual isolation makes it the plan users remember and select.

---

### 5.4 Serial Position Effect

> Users best remember first and last items -- primacy effect and recency effect.

**Origin:** Herman Ebbinghaus -- memory and forgetting curve research.

**Takeaways:**
- Place the most important actions at the start and end of lists, menus, and flows.
- Put key navigation at far-left and far-right positions.
- Mid-list items need extra visual weight if they matter.

**Example:** iOS tab bars place Home (most common) at far left and Profile (identity anchor) at far right. Middle tabs hold secondary features -- the positions users least recall unprompted.

---

## 6 -- System and Complexity

Apply these principles to manage system complexity and focus effort where it matters most.

---

### 6.1 Jakob's Law

> Users spend most time on _other_ sites and prefer yours to work the same way.

**Origin:** Jakob Nielsen -- Nielsen Norman Group.

**Takeaways:**
- Follow established conventions for common patterns (nav, search, forms).
- Innovate where it adds value, not for novelty.
- When breaking convention, provide a gradual migration path.

**Example:** YouTube's 2017 Material Design redesign let desktop users switch between old and new interfaces, avoiding mental-model shock and collecting feedback before full rollout.

---

### 6.2 Mental Model

> A compressed internal representation of how a system works, built from past experience.

**Origin:** Kenneth Craik, 1943 -- _The Nature of Explanation_.

**Takeaways:**
- Match interface metaphors to users' existing mental models.
- Use familiar patterns before introducing novel ones.
- Test whether your conceptual model matches users' expectations.

**Example:** A file manager using folder icons and tree hierarchy matches the mental model from physical filing cabinets -- even though underlying storage is nothing like physical folders.

---

### 6.3 Tesler's Law (Conservation of Complexity)

> Every system has irreducible complexity -- it must be borne by either the system or the user.

**Origin:** Larry Tesler, mid-1980s -- Xerox PARC.

**Takeaways:**
- Absorb complexity into the system rather than exposing it to the user.
- Simplify the interface, not the underlying capability.
- When complexity must be exposed, provide sensible defaults.

**Example:** A tax-filing app that auto-imports W-2 data, pre-fills known fields, and only asks questions the system cannot answer. The tax code is irreducibly complex; the app absorbs as much as possible.

---

### 6.4 Postel's Law (Robustness Principle)

> Be liberal in what you accept, conservative in what you send.

**Origin:** Jon Postel, RFC 761 (1980) -- TCP design guideline.

**Takeaways:**
- Accept varied input formats (case, spacing, abbreviations).
- Normalise and validate internally, not by rejecting user input.
- Output consistently formatted, predictable responses.

**Example:** A search field treating "new york," "New York," "NYC," and "new york city" as equivalent -- accepting liberal variations, returning consistently formatted results.

---

### 6.5 Occam's Razor

> Among equally effective solutions, prefer the one with fewest assumptions and elements.

**Origin:** William of Ockham, c. 1287-1347 -- _lex parsimoniae_.

**Takeaways:**
- Remove elements that do not serve the user's task.
- Fewer elements means fewer things competing for attention.
- Simplicity is not the absence of features but the absence of unnecessary ones.

**Example:** A landing page stripped of sidebar, footer links, and secondary nav -- keeping only headline, value prop, and a single CTA -- converts better because nothing competes for attention.

---

### 6.6 Pareto Principle (80/20 Rule)

> Roughly 80% of effects come from 20% of causes.

**Origin:** Vilfredo Pareto, late 19th century.

**Takeaways:**
- Identify and optimise the 20% of features that drive 80% of usage.
- Fix the top issues first -- do not spread effort evenly.
- Surface the most-used actions prominently; hide the rest.

**Example:** Microsoft found fixing the top 20% of reported bugs eliminated 80% of user-encountered errors. Prioritising high-frequency issues over completeness delivered more value faster.

---

### 6.7 Parkinson's Law

> Work expands to fill the time available for its completion.

**Origin:** Cyril Northcote Parkinson, 1955 -- _The Economist_.

**Takeaways:**
- Reduce friction to compress task completion time.
- Auto-fill, pre-select, and shortcut wherever possible.
- Fewer steps means less time for distraction and abandonment.

**Example:** A checkout flow auto-filling shipping from saved addresses, pre-selecting last-used payment, and presenting a single "Place Order" button completes in seconds. A 6-step checkout with empty fields inflates to fill whatever patience remains.

---

## Design Review Checklist

Run these checks against every screen or flow. Each item references the law(s) it enforces.

- [ ] **Touch targets** are at least 44x44px; primary actions are within thumb reach (Fitts's Law)
- [ ] **Choices per screen** do not exceed 5-7 without grouping or progressive disclosure (Hick's Law, Miller's Law, Choice Overload)
- [ ] **Response time** is under 400 ms for interactive actions, with indicators for longer waits (Doherty Threshold)
- [ ] **Interruptions** are minimised; confirmations only for destructive actions (Flow)
- [ ] **Related content** is chunked and visually grouped (Chunking, Proximity, Common Region)
- [ ] **Cognitive load** is reduced: auto-fill, sensible defaults, progressive disclosure (Cognitive Load, Tesler's Law)
- [ ] **Visual hierarchy** directs attention to primary actions (Selective Attention, Von Restorff Effect)
- [ ] **Gestalt grouping** is intentional: proximity, similarity, connectedness, containment (Gestalt laws)
- [ ] **Navigation and conventions** follow established patterns (Jakob's Law, Mental Model)
- [ ] **Progress indicators** show completion state for multi-step flows (Goal-Gradient Effect, Zeigarnik Effect)
- [ ] **Key actions** are placed at start and end of lists/menus (Serial Position Effect)
- [ ] **Action labels** are specific, not ambiguous (Cognitive Bias)
- [ ] **Error recovery** is easy; destructive actions are reversible (Paradox of the Active User)
- [ ] **Visual polish** is consistent: typography, spacing, colour (Aesthetic-Usability Effect)
- [ ] **Peak moments** are designed; flows end positively (Peak-End Rule)
- [ ] **Input handling** is liberal: accepts varied formats (Postel's Law)
- [ ] **Simplicity** is verified: no unnecessary elements (Occam's Razor, Pareto Principle)

---

_Based on Laws of UX by Jon Yablonski._

---
name: webdesign-source-browser
tags: [design, inspiration, templates, landing-page, references, examples, web-design, gallery, shortlist, motion]
description: "Find modern web design inspiration, template libraries, landing page references and motion-first examples from approved external sources. Use when the operator asks for website inspiration, wants examples or templates, wants to browse references together, or needs a shortlist of design directions with source metadata."
metadata:
  player-one:
    summary: "Finding web design inspiration, template libraries, landing-page references and motion-first examples from approved external sources, as a shortlist with source metadata. Discovery only, not building the site (`website-builder`); applying a refero.design style is `refero-styles`."
---

# Web Design Source Browser

Use this skill when the operator wants design inspiration rather than implementation: references, templates, examples, landing pages, motion ideas, modern layouts, or a shortlist of websites to review together.

## Objective

Find strong web design references from approved sources, classify each source consistently, and present options in a way that matches the source's preview limitations.

This skill is for discovery work, not for building the site itself.

## Source registry schema

Every source should be described with the same fields:

- **type**: `inspiration-gallery` | `template-library` | `motion-first`
- **region**: geographic signal such as `global`, `japan`, `germany-dach`, `uk`, `europe`
- **access**: `free` | `mixed` | `paid`
- **handling**: one or more of `inline-preview`, `new-tab-only`, `browser-first`, `fetch-friendly`
- **confidence**: `verified` | `tentative`
- **best-for**: short plain-language summary
- **notes**: practical usage note for the agent
- **entry-url**: best starting page for that source
- **sample-links**: 2-3 concrete links worth opening with the operator
- **interaction-mode**: `preview-first` | `new-tab-first` | `fetch-first` | `browser-first`
- **test-for**: what the operator should react to when reviewing examples
- **good-prompts**: short examples of briefs this source answers well
- **preview-image-url**: optional direct image or thumbnail URL for quick visual scanning in chat

Use `verified` only when the behaviour was directly checked in this workspace. Use `tentative` when the label comes from research, not direct testing.

## Quick preview assets

When a source exposes stable thumbnail or screenshot URLs, agents may include a direct image link for faster browsing.

Use this order of preference:
1. **Source thumbnail or screenshot URL** when the source exposes one cleanly
2. **Sample page URL** if the source does not expose a reliable image
3. **A `url` tab beside the chat** (the `panels` tool) if the site is `inline-preview`
4. **New-tab link** if embedding is blocked

Rules:
- Prefer image URLs that come from the source's own listing or detail page
- In webchat, direct hotlinked image URLs can be shown inline with normal markdown image syntax when the upstream host allows it
- Do not assume hotlinked images will keep working; some sources block or rotate asset URLs
- Treat `preview-image-url` as a convenience, not the primary record
- If image links are unstable, keep `sample-links` as the main interaction path
- For JS-heavy sites, an image can be the fastest first pass before opening the live page

## Working method

### 1. Classify the brief first

Before searching, identify what the operator actually wants:
- landing page or full website
- minimal, editorial, premium, motion-heavy, corporate, playful, app-like
- inspiration only or a reusable template
- quiet and simple or visually bold
- global references or a regional aesthetic

If the operator gives a loose prompt like 'show me something cool', narrow it into 2-3 visual directions and shortlist against those.

### 2. Start with the lightest useful source

For each candidate source:
- use `web_fetch` when you only need to classify the source or inspect a known page
- open a `panels` `url` tab when live preview is likely to help the operator
- do not assume every site can be shown in a tab
- prefer `fetch-friendly` or `inline-preview` sources early in the session
- move to `browser-first` sources when visual quality matters more than fast triage

### 3. Present shortlists clearly

When giving the operator options, use this structure:
- **Name**
- **Link**
- **Style**
- **Best for**
- **Region**
- **Access**
- **Handling**
- **What to inspect**

Keep the first pass tight: 3-5 options, not a dump.

### 4. Source interaction method

For each shortlisted source, give the operator a practical way to inspect it.

#### Minimum interaction pack
For each source in a live shortlist, try to provide:
- one **entry-url**
- one or two **sample-links**
- one **test-for** note
- one **preview-image-url** if a reliable image is available

#### Recommended interaction order
- Use **preview-image-url** for a fast visual skim when it is stable
- Use a **`panels` `url` tab** when the site is `inline-preview`
- Use direct **sample-links** when the operator wants to inspect a specific example quickly
- Use **new-tab** behaviour when the site blocks embedding
- Use **browser-first** behaviour when the site's real value is motion, interaction, or deep browsing

#### What to ask the operator
After showing examples, ask for a tight reaction in this format:
- **like**
- **dislike**
- **borrow**
- **avoid**

This gives a clean taste signal for the next batch.

### 5. Preview behaviour rules

#### If the source is `inline-preview`
Open it in a `panels` `url` tab and tell the operator what should now be visible. Reuse one tab for the references you show in turn (`panels` `update` with the next `url`).

#### If the source is `new-tab-only`
Explain that the site blocks inline embedding and provide the direct link.

#### If the source is `browser-first`
Treat live browsing as the primary mode. Do not rely on `web_fetch` for rich classification beyond title-level metadata.

#### If the source is `fetch-friendly`
Use the fetched content to shortlist quickly before opening anything.

## Source registry

### Landing page and one-page galleries

#### One Page Love
- **url**: `https://onepagelove.com/`
- **type**: `inspiration-gallery`
- **region**: `global`
- **access**: `mixed`
- **handling**: `fetch-friendly`, `inline-preview`
- **confidence**: `verified`
- **best-for**: polished landing pages, SaaS pages, one-page sites, section ideas
- **notes**: strong first stop for modern landing page references; easy to shortlist from title, category, and section metadata

#### Lapa Ninja
- **url**: `https://www.lapa.ninja/`
- **type**: `inspiration-gallery`
- **region**: `global`
- **access**: `mixed`
- **handling**: `inline-preview`
- **confidence**: `tentative`
- **best-for**: conversion-focused layouts, modern SaaS pages, full-page comparisons
- **notes**: strong for live browsing because screenshots and recordings make comparison fast

#### Land-book
- **url**: `https://land-book.com/`
- **type**: `inspiration-gallery`
- **region**: `global`
- **access**: `free`
- **handling**: `browser-first`
- **confidence**: `tentative`
- **best-for**: polished startup aesthetics, hero sections, product-marketing pages
- **notes**: high quality, but better in a real browser than in lightweight fetch flows

#### Muzli Inspiration
- **url**: `https://muz.li/inspiration/`
- **type**: `inspiration-gallery`
- **region**: `global`
- **access**: `free`
- **handling**: `fetch-friendly`
- **confidence**: `tentative`
- **best-for**: broad trend sweeps and extra examples after stronger primary sources
- **notes**: useful as a supporting source, not usually the first stop

### Full-site inspiration libraries

#### Site of Sites
- **url**: `https://www.siteofsites.co/`
- **type**: `inspiration-gallery`
- **region**: `global`
- **access**: `free`
- **handling**: `inline-preview`
- **confidence**: `tentative`
- **best-for**: contemporary full-site browsing, style filters, platform-led narrowing
- **notes**: useful for live discovery because filters and current entries are easy to scan

#### Siteinspire
- **url**: `https://www.siteinspire.com/`
- **type**: `inspiration-gallery`
- **region**: `global`
- **access**: `free`
- **handling**: `browser-first`
- **confidence**: `tentative`
- **best-for**: brand sites, portfolios, studio work, broader aesthetic exploration
- **notes**: high-value source, but less suitable for fetch-led triage

#### Awwwards
- **url**: `https://www.awwwards.com/`
- **type**: `inspiration-gallery`, `motion-first`
- **region**: `global`
- **access**: `mixed`
- **handling**: `inline-preview`
- **confidence**: `tentative`
- **best-for**: high-end interaction ideas, motion, experimental layouts, trend scouting
- **notes**: strong when the operator wants ambitious references, less useful for purely practical conversion work

#### Godly
- **url**: `https://godly.website/`
- **type**: `inspiration-gallery`
- **region**: `global`
- **access**: `free`
- **handling**: `new-tab-only`
- **confidence**: `tentative`
- **best-for**: current startup, portfolio, and product-site references
- **notes**: good for outbound examples, but not as strong for inline triage

#### CSS Nectar
- **url**: `https://www.cssnectar.com/`
- **type**: `inspiration-gallery`
- **region**: `global`
- **access**: `free`
- **handling**: `inline-preview`
- **confidence**: `tentative`
- **best-for**: browse-friendly shortlisting of strong recent sites with quick descriptions
- **notes**: useful when you want something more structured than awards-heavy curation

#### Admire The Web
- **url**: `https://www.admiretheweb.com/`
- **type**: `inspiration-gallery`
- **region**: `uk`, `global`
- **access**: `free`
- **handling**: `inline-preview`
- **confidence**: `tentative`
- **best-for**: broad contemporary full-site inspiration
- **notes**: good general-purpose backup when top-tier galleries do not fit the brief

#### Httpster
- **url**: `https://httpster.net/`
- **type**: `inspiration-gallery`
- **region**: `global`
- **access**: `free`
- **handling**: `fetch-friendly`
- **confidence**: `tentative`
- **best-for**: typographic, minimal, brutalist, editorial references
- **notes**: useful when the operator wants something less SaaS-shaped

#### Minimal Gallery
- **url**: `https://minimal.gallery/`
- **type**: `inspiration-gallery`
- **region**: `global`
- **access**: `free`
- **handling**: `fetch-friendly`
- **confidence**: `tentative`
- **best-for**: premium minimalist brand and studio references
- **notes**: good when the brief needs reduction and restraint rather than variety

#### Siiimple
- **url**: `https://www.siiimple.com/`
- **type**: `inspiration-gallery`
- **region**: `global`
- **access**: `free`
- **handling**: `fetch-friendly`
- **confidence**: `tentative`
- **best-for**: ultra-minimal precedent and stripped-back interface references
- **notes**: use when the operator clearly wants minimal over expressive

### UI reference and pattern libraries

#### Mobbin
- **url**: `https://mobbin.com/`
- **type**: `inspiration-gallery`
- **region**: `global`
- **access**: `mixed`
- **handling**: `inline-preview`
- **confidence**: `tentative`
- **best-for**: product UI, dashboards, onboarding, user flows, pattern mining
- **notes**: one of the best sources when the operator wants real product patterns rather than marketing pages

#### Refero Styles (preferred starting point)
- **url**: `https://styles.refero.design/`
- **type**: `inspiration-gallery`
- **region**: `global`
- **access**: `free`
- **handling**: `fetch-friendly`, `inline-preview`
- **confidence**: `verified`
- **best-for**: curated brand design styles (fonts, colour palettes, DESIGN.md, prompts) — the fastest way to anchor a build to a specific aesthetic
- **notes**: **Default first stop for any website build.** Use the `refero-styles` skill — it fetches the gallery and shows a stacked figure-caption shortlist the operator can pick from in one turn, and the apply mode wires the chosen style's tokens.css + DESIGN.md into `.refero/<brand>/`. Prefer this over generic inspiration galleries when the brief is "make it look like X" or the operator wants a clear style anchor before writing any code.

#### Refero (full site)
- **url**: `https://refero.design/`
- **type**: `inspiration-gallery`
- **region**: `global`
- **access**: `mixed`
- **handling**: `browser-first`
- **confidence**: `tentative`
- **best-for**: broader interface pattern lookup beyond the styles gallery
- **notes**: use the parent site only if Refero Styles doesn't have a match — pattern lookups beyond curated styles are browser-first

#### Tailwind Plus
- **url**: `https://tailwindui.com/`
- **type**: `template-library`
- **region**: `global`
- **access**: `paid`
- **handling**: `inline-preview`
- **confidence**: `tentative`
- **best-for**: modern SaaS sections, landing-page structure, implementation-minded inspiration
- **notes**: valuable when discovery may turn into build work using Tailwind

#### shadcn/ui
- **url**: `https://ui.shadcn.com/docs/components`
- **type**: `template-library`
- **region**: `global`
- **access**: `free`
- **handling**: `fetch-friendly`
- **confidence**: `tentative`
- **best-for**: component-level ideas, modern app UI direction, design-to-build handoff
- **notes**: better for patterns and implementation than for pure visual inspiration

#### Uiverse
- **url**: `https://uiverse.io/`
- **type**: `template-library`
- **region**: `global`
- **access**: `free`
- **handling**: `browser-first`
- **confidence**: `tentative`
- **best-for**: micro-interactions, playful components, quick embellishment ideas
- **notes**: useful as a secondary source, narrower and less strategic than the top references above

### Template libraries and implementation-adjacent sources

#### Framer Marketplace
- **url**: `https://www.framer.com/marketplace/`
- **type**: `template-library`
- **region**: `global`
- **access**: `mixed`
- **handling**: `fetch-friendly`
- **confidence**: `tentative`
- **best-for**: modern website templates and realistic starting points for Framer-oriented work
- **notes**: useful when inspiration could quickly become a shipped site

#### Webflow Marketplace
- **url**: `https://webflow.com/marketplace`
- **type**: `template-library`
- **region**: `global`
- **access**: `mixed`
- **handling**: `fetch-friendly`
- **confidence**: `tentative`
- **best-for**: build-ready references, Webflow-native starting points, implementation-adjacent browsing
- **notes**: strong bridge between inspiration and practical delivery

#### Made in Webflow
- **url**: `https://webflow.com/made-in-webflow`
- **type**: `template-library`
- **region**: `global`
- **access**: `mixed`
- **handling**: `fetch-friendly`
- **confidence**: `tentative`
- **best-for**: build-adjacent inspiration that can quickly become a Webflow starting point
- **notes**: useful when the operator wants real output from the platform, not just marketplace cards

#### Framer Gallery
- **url**: `https://www.framer.com/examples/`
- **type**: `inspiration-gallery`, `motion-first`
- **region**: `global`
- **access**: `free`
- **handling**: `fetch-friendly`
- **confidence**: `tentative`
- **best-for**: motion-rich startup, agency, and landing-page references tied to a familiar build platform
- **notes**: good bridge between inspiration and a likely implementation path

#### UI8
- **url**: `https://ui8.net/`
- **type**: `template-library`
- **region**: `global`
- **access**: `paid`
- **handling**: `browser-first`
- **confidence**: `tentative`
- **best-for**: buying polished UI kits, templates, and asset packs
- **notes**: more useful as a marketplace than as a primary inspiration gallery

#### HTML5 UP
- **url**: `https://html5up.net/`
- **type**: `template-library`
- **region**: `global`
- **access**: `free`
- **handling**: `fetch-friendly`, `new-tab-only`
- **confidence**: `verified`
- **best-for**: plain, minimal, clean starter templates and editorial-style layouts
- **notes**: blocks iframe embedding on the main site and template pages

### Motion-first sources

#### The FWA
- **url**: `https://thefwa.com/`
- **type**: `inspiration-gallery`, `motion-first`
- **region**: `uk`, `global`
- **access**: `mixed`
- **handling**: `browser-first`
- **confidence**: `tentative`
- **best-for**: experimental, interaction-heavy digital work and agency-led references
- **notes**: use when the operator wants ambitious motion and interactive ideas rather than conversion-first layouts

### Regional and non-English-friendly sources

#### Japan Web Design
- **url**: `https://japanwebdesign.com/`
- **type**: `inspiration-gallery`
- **region**: `japan`
- **access**: `free`
- **handling**: `inline-preview`
- **confidence**: `tentative`
- **best-for**: Japanese web aesthetics with low operator friction
- **notes**: good first stop for Japan-focused references because the UI is English-facing

#### MUUUUU.ORG
- **url**: `https://muuuuu.org/`
- **type**: `inspiration-gallery`
- **region**: `japan`
- **access**: `free`
- **handling**: `fetch-friendly`
- **confidence**: `tentative`
- **best-for**: Japanese production references with creator credits and strong local signal
- **notes**: useful even with a Japanese-first interface when local taste matters

#### SANKOU!
- **url**: `https://sankoudesign.com/`
- **type**: `inspiration-gallery`
- **region**: `japan`
- **access**: `free`
- **handling**: `new-tab-only`
- **confidence**: `tentative`
- **best-for**: mainstream Japanese corporate, campaign, and landing-page references
- **notes**: high-value regional source even though it is not optimised for inline preview

#### German Web Awards
- **url**: `https://germanwebawards.com/`
- **type**: `inspiration-gallery`
- **region**: `germany-dach`
- **access**: `mixed`
- **handling**: `fetch-friendly`
- **confidence**: `tentative`
- **best-for**: German agency work and polished commercial projects with local-market relevance
- **notes**: strong when the operator wants DACH-flavoured references rather than generic global startup design

#### German Design Award Gallery
- **url**: `https://www.german-design-award.com/`
- **type**: `inspiration-gallery`
- **region**: `germany-dach`
- **access**: `free`
- **handling**: `fetch-friendly`
- **confidence**: `tentative`
- **best-for**: premium German communication and digital work with strong design pedigree
- **notes**: useful for higher-end brand and communication references

## Recommended default source order

For most modern discovery tasks, start in this order:
1. **Refero Styles** — always first when the brief is about *style anchoring* ("make it look like X", "match this vibe", "show me some styles"). Use the `refero-styles` skill.
2. One Page Love or Lapa Ninja — for landing-page references when Refero Styles doesn't anchor it
3. Site of Sites or Mobbin
4. Awwwards, Siteinspire, or Land-book
5. Framer Marketplace, Webflow Marketplace, or Tailwind Plus
6. Regional sources only when the brief explicitly calls for local taste or a non-English market signal

## Output rules

- Lead with the best match, not a giant list
- Group sources by design intent when useful: minimal, polished landing page, motion-heavy, template-first, regional
- Mention access level when relevant
- Tell the operator how the preview will work before opening it
- Keep recommendations concrete and opinionated
- Prefer `verified` sources when the operator needs dependable preview behaviour quickly

## Do not

- Assume every inspiration site can be shown in a tab
- Assume `web_fetch` is enough for `browser-first` sites
- Mix galleries and template libraries without saying which is which
- Flood the operator with too many choices in the first pass
- Treat discovery work as implementation work

## Example operator prompts

Use this skill when the operator says things like:
- 'find me some modern landing page inspiration'
- 'show me a few nice template sites'
- 'I want refs for a clean minimal site'
- 'find motion-heavy website inspiration'
- 'show me examples and preview them with me'
- 'find a plain but modern template library'
- 'show me Japanese website inspiration'
- 'find me DACH or European references'

## Next-step handoff

After a direction is chosen, either:
- continue with a design shortlisting pass
- hand off to a design specialist
- move into `website-builder`, carrying the chosen reference's screenshot and page URLs into its "Building from a selected reference"

This skill ends when the operator has a clear set of references or a preferred design direction.

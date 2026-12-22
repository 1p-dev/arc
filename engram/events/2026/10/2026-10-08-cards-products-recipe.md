> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The products recipe (lane cards-products)

Date: 2026-10-08. Lane file: an internal plan (an internal plan, no longer in the tree). Rulings 57, 60, 62 and 63 in an internal plan

## Why

Asked for a top-spec desktop (chat `<tenant>` on dev-host), the agent fetched the `compare` and `options` recipes, used neither, and composed a bare Column of `[Image, Text, Text]` blocks: no card surfaces, facts, price, rating, badge or link. No recipe was a product to read, and without one (or the `ui-cards` skill) the agent knew only those components.

## What landed

- `runtime/assets/ui-cards/recipes/products.json`: a Card per product in a two-column Grid (two-up on a desktop, one column on a phone by the Grid rules of lanes layout-3 and responsive), each the picture (`largeFeature`, `fit: "contain"`), the name at h2, the demo's price line (`Row [Text h2, Text caption]`), `Row [Rating, Badge]` where known, a two-column FactList of four to six facts, one body line and a Link to the maker (ruling 62). Every value literal, so one product drops a part alone. No final actions: the nano lists it under "to read".
- Pointers in the when lines of compare, options, results and detail; products points back to compare for specs side by side.
- Nano bytes: list 222, section 2,214 (after ruling 63's 2,204).
- Fluency harness: task `recipe-desktops` and `expect.links` (`linksTo` in `scripts/probes/ui-cards-fluency/validate.mjs`), 180 cells.
- `ui/dev-cards/gallery-products.{html,tsx,shoot.mjs}`: gallery, demo shots and pairs.

## Gotchas a future agent needs

- A `header` Image always covers its box (`ui/src/components/ui-cards/components/Image.tsx`), whatever `fit` says. A product shot on white must be `largeFeature` (or `mediumFeature`) with `fit: "contain"`.
- A Card in a Grid is a tile (`data-tier="tile"`): its first feature picture is the demo's stay picture, flush and 132 px tall at every width (`styles/components.css:54`), and an h2 inside a tile is the stat tile's figure, 22 px at 650 (`components.css:98`). A product name at h2 in a tile therefore draws larger than the demo's stay name (14/600). Named as a renderer difference, not fixed.
- Lenovo UK product pages render prices client side: `curl` gets HTML without prices and WebFetch gets a 403. Headless Chrome (playwright-core, keyring-free flags, en-GB locale) reads models, prices, ratings and the gallery image URLs. Apple's UK buy page carries its configurations' prices in the page's JSON, readable with `curl`.
- Apple's store image server (`store.storeimages.cdn-apple.com/.../as-images.apple.com/is/<name>?wid=&hei=&fmt=`) letterboxes with white when `wid` and `hei` differ from the native aspect; `fmt=png-alpha` returns an RGBA PNG whose ground is still opaque. Lenovo's `p*-ofp.static.pub/fes/cms/...png` product shots are transparent.
- A live proof of a recipe dev-host's runtime does not have yet: ask Dev-host in a fresh chat in the live-test project to call `ui_show` with the recipe's title, summary and components verbatim (`.local/cards-shots/products/tools/live-products.mjs`, from the recipes lane's `live-recipes.mjs`), from a lane-own copy of the paired browser profile so the shared one is not locked.
- A lane branch with uncommitted work can follow `main` by `git stash push -u`, `git merge --ff-only main`, `git stash pop`, then resolve the byte pins.
- `pkill -f "<pattern>"` where the pattern also appears in the issuing command line kills the session's own shell (exit 144). Stop a dev server by its PID.

## Open

- `stays`' when line still names "products or offers to choose and book".
- Six renderer differences against the demo's stays and opened card, listed in the lane file, for cards-polish if wanted.
- Not deployed; the live fluency matrix not run.

## Current retrieval

- an internal note

---
name: goplaces
description: "Query the Google Places API (New) with the goplaces CLI: text search, place details, and resolve. Activate when the user says: find a place, look up a business location, search nearby restaurants, get place details, Google Places."
tier: deferred
tags: [places, google, location, maps, search, business]
homepage: https://github.com/steipete/goplaces
metadata:
  {
    "player-one":
      {
        "emoji": "📍",
        "summary": "Query the Google Places API with the goplaces CLI: text search, nearby, place details, resolve. Applies when the user wants to find a place or business, search nearby restaurants or get place details. Needs the goplaces binary and a Places API key from the vault; calls may be billed.",
        "requires": { "bins": ["goplaces"] },
        "install":
          [
            {
              "id": "brew",
              "kind": "brew",
              "formula": "steipete/tap/goplaces",
              "bins": ["goplaces"],
              "label": "Install goplaces (brew)",
            },
          ],
      },
  }
---

# goplaces

Modern Google Places API (New) CLI. Human output by default, `--json` for scripts.

Install

- Homebrew: `brew install steipete/tap/goplaces`

Credential use

- Load `vault-use`, find the Google Places item, then run commands as `player-one-vault env GOOGLE_PLACES_API_KEY='vault:{item-id}' goplaces ...`.
- An existing grant works immediately; otherwise request access with `oc_vault`. Reuse it for route and directions calls only when it is the intended key.
- Do not use a key file or persistent environment variable. Keep API restrictions and quota limits enabled because these calls may be billed.

Common commands

- Search: `goplaces search "coffee" --open-now --min-rating 4 --limit 5`
- Bias: `goplaces search "pizza" --lat 40.8 --lng -73.9 --radius-m 3000`
- Pagination: `goplaces search "pizza" --page-token "NEXT_PAGE_TOKEN"`
- Resolve: `goplaces resolve "Soho, London" --limit 5`
- Details: `goplaces details <place_id> --reviews`
- JSON: `goplaces search "sushi" --json`

Notes

- `--no-color` or `NO_COLOR` disables ANSI color.
- Price levels: 0..4 (free → very expensive).
- Type filter sends only the first `--type` value (API accepts one).

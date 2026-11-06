# Vendored A2UI v0.9.1 schemas

Byte-identical copies of the official A2UI v0.9.1 JSON Schemas, kept so the runtime can validate a card against the standard without an A2UI package (private-repo/1p/plans/ui-cards/sections/03-tools-and-the-round-trip.md section 1). The doors lane compiles them with ajv in `runtime/src/ui-cards/validate.ts`; this directory only holds them.

## Upstream

- Repository: `https://github.com/a2ui-project/a2ui` (GitHub serves `https://github.com/google/A2UI`, the address the design names, as a redirect to it).
- Licence: Apache License 2.0, the repository's `LICENSE` (commit `0b614905130885f5178c0a18bd625861f1a9dc41`, 2026-08-11). The Apache text (its first 202 lines) is copied beside the schemas as required for redistribution. Upstream's file carries, after the Apache text, an MIT notice for `eval/bin/transcrypt`, a script that is not vendored here; that notice names two contributors by email, the repository's secret scan refuses personal addresses, and a notice for a file that is not redistributed is not owed, so it is left out. The upstream file's own sha256 is `cb64c585030539d0efa75d6b675a431db9c5cc92545c51e09462e92143f1a55c`.
- There is no `v0.9.1` git tag upstream. The tags are `v0.8` (the v0.8 spec) and `v0.9` (`19919ef4c8ad3185867f70386fa4669284d7714c`, 2026-04-06); the v0.9.1 specification is the closed directory `specification/v0_9_1/` on `main`, whose README says it is the current production release and takes no further changes. These copies were taken from `main` at `a897e21895082125bfefe9d0033d4e53393293e7` (2026-10-07), the tip when the lane vendored them.
- Each file below names the last commit that changed it on `main`, so a later diff against upstream can start from the right place.

## Files

| Here | Upstream path | Last changed | sha256 |
| --- | --- | --- | --- |
| `server_to_client.json` | `specification/v0_9_1/json/server_to_client.json` | `73d75a6554c8e7e9ab24c61e26e0db9f6d20eca6` (2026-09-01) | `ed1ee11b4f1e94dd08ebe0d57bedb436cb452cc546d26cae407858ae477af288` |
| `client_to_server.json` | `specification/v0_9_1/json/client_to_server.json` | `5ab4eac35d07f0964e4eaa4f445fd34a01559a64` (2026-06-08) | `f049f8a554296a603cd3c1cef37dd6811006dc90e3ff52ce845d1674cd00a6b7` |
| `common_types.json` | `specification/v0_9_1/json/common_types.json` | `c712e0fee618250d730487583a8ef31c732c48c5` (2026-05-29) | `ac79788e95e5bdf0a39808953593a53c1bc9fcdcdb55480f4610613c6591e94c` |
| `basic_catalog.json` | `specification/v0_9_1/catalogs/basic/catalog.json` | `4d4b3e3197977afe7ac18ce67200299db5b27259` (2026-07-31) | `8cc94d0a482e67048f9fc989964ca5da56fe42f531d919315a508989fb22e13e` |
| `LICENSE` | `LICENSE`, lines 1 to 202 (the Apache text; see above) | `0b614905130885f5178c0a18bd625861f1a9dc41` (2026-08-11) | `aac73b3148f6d1d7111dbca32099f68d26c644c6813ae1e4f05f6579aa2663fe` |

`a2ui-chat-catalogue.test.ts` pins the four schema hashes, so an edit here fails a test rather than drifting from the standard.

## What a reader of these files needs to know

- The design names three schemas (the server-to-client messages, the client-to-server messages, the standard catalogue). `common_types.json` is the fourth file because the other three reference it by `$id` (`https://a2ui.org/specification/v0_9/common_types.json`) for `ComponentCommon`, `ChildList`, `DataBinding`, the `Dynamic*` types, `Checkable` and `Action`; ajv cannot compile the catalogue without it.
- The `$id` values inside the v0.9.1 files still read `v0_9`: upstream kept the v0.9 identifiers, and the `version` enum in both message schemas accepts `"v0.9"` and `"v0.9.1"`. v0.9.1 differs from v0.9 only in the MIME type (`application/a2ui+json`) and the surface-id uniqueness rule (`specification/v0_9_1/docs/evolution_guide.md`).
- `server_to_client.json` references the catalogue through the placeholder `catalog.json` (`$ref: "catalog.json#/$defs/anyComponent"` and `#/$defs/theme`), and `common_types.json` references `catalog.json#/$defs/anyFunction`. A validator maps that name to `basic_catalog.json`, or to Player One's own catalogue, when it adds the schemas; the protocol document describes this indirection as the way a client catalogue replaces the basic one.
- `basic_catalog.json` is the catalogue the model fluency study validated against. Player One's catalogue (`../a2ui-chat-catalogue.mjs`) keeps its standard components and names but drops `Video` and `Modal`, removes `TextField.validationRegexp` and the `obscured` variant, registers neither `regex` nor `openUrl`, and adds its own components; the canon module's header records why.
- The `DateTimeInput.min` and `max` definitions carry an `if`/`then` with a `oneOf` of the `date`, `time` and `date-time` formats that overlap for a literal date, so a strict format-checking validator refuses every literal; the canon treats them as plain strings and leaves parsing to the renderer.

---
date: 2026-06-29
topic: configurable zones shipped (settings.zones + policies + scaffold user/); zone filing rules live in WRITE.md not tool responses; and the principle that context_search (heavily-used) responses must stay LIGHT — the memory provenance line was collapsed to one gated line
---

# Memory zones + keeping context_search light

Continues [2026-06-29-memory-provenance-legend-and-no-migration-rollout.md](29-memory-provenance-legend-and-no-migration-rollout.md). All in-place (no relocation), LIVE on dev-host.

## Configurable zones (d6a15c84)

A memory system's `memory/` is now divided into **zones**, each with a **mutation policy** — what the agent may do to its structure. Operator picks any combination; everything under `memory/` stays Fold-indexed regardless.

| Policy | Agent does | Zone (default) |
|---|---|---|
| `curated` | continuously organizes (inbox → concepts/events) | inbox, concepts, events |
| `sharded` | mechanical tidy for navigability only, never by meaning | library |
| `organize-once` | one intelligent pass on a fresh drop, then **hands-off** | user |
| `untouched` | never moves/renames | a mount (e.g. Google Drive) |

- Types `ZonePolicy` / `MemoryZone` + `zones` on `MemorySystemSettings` (null ⇒ `DEFAULT_ZONES`); validating parse in `readSettings`; `resolveZones()` + `zonePolicyForPath()` helpers — [memory-systems.ts](../../../../plugin/src/memory-systems.ts).
- Scaffold `user/` + `events/` and write zones into settings.json on create ([memory-system-create.ts](../../../../plugin/src/tools/memory-system-create.ts)) + core provisioning ([core-agent-memory.ts](../../../../plugin/src/core-agent-memory.ts)).
- **Preserve zones across whole-object settings writes** — the RPC `settings_set` and the tool both read-modify-write so a sleep/skill change can't clobber a system's zone config (the documented clobber footgun). UI `MemorySystemSettings` gains optional `zones` for round-trip.
- Config shape: `"zones": [{ "path": "user", "policy": "organize-once" }, { "path": "drive", "policy": "untouched", "mount": "gdrive:…" }]`. Backward-compatible: existing systems with no `zones` resolve to the default set.

**No bulk-import engine.** `save_memory` is a *guide* tool (returns READ.md/WRITE.md; the agent writes files itself) — there is no deterministic drop-router. So zones are enforced by **agents reading the config + WRITE.md**, plus the **hard ACL guarantee** (no write on a zone ⇒ can't reorganize it). The `user/` organize-once and `untouched` behaviors are agent behavior guided by the zone policy, not a tool.

**Zone filing rules live in WRITE.md, NOT tool responses** (operator steer). WRITE.md is already surfaced in full by the `save_memory` guide, so the agent finds zone rules there — no need to inline them into tool output.

## Principle: context_search responses must stay LIGHT (da664d21)

`context_search` fires every turn on every agent, so anything added to its response is paid constantly. The memory-system **provenance line** (added earlier) was collapsed: from a header + a bullet per system to **ONE line**, and **gated** — it now only appears when a hit comes from **another agent's memory, a shared, or a public system** (the trust boundary); the agent's **own internal** memory is skipped (provenance obvious). `MemoryProvenance` gained `owners` so `formatResults` can detect "your own". General rule: **hot-path tool responses must be cheap** — push detail to WRITE.md / a loadable skill, not the every-turn output.

## Still pending (the rest of the zones feature)

- **Create-skill + templates** — capture title (README heading), summary (`## Summary`), "which agents should search this" (access r/s), and the zone set; write a **zone-aware WRITE.md** (curated vs library vs user/organize-once vs untouched-mount). Markdown/skill work; in-place.
- **Promote / engram agent** — honor zone policies: skip `untouched`, run the one-time pass on a fresh `user/` batch (manifest marker to tell new from settled), never promote `user/`/`library` into concepts.

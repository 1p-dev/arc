# Agent system-log queries

`logs_query` reads the gateway's configured JSONL through the shared logging runtime rather than spawning `journalctl`. Default rolling paths scan matching dated siblings; custom paths remain exact. Queries use half-open `[since, until)` ranges, one captured relative-time origin, bounded backwards chunks and sparse timestamp probes.

Malformed lines and concurrent changes are tolerated. Results are chronological, omit filesystem paths and report completeness, truncation, scan counts and whether the requested start was reached. Source work is capped at 200 MB and 20,000 matches; responses at 500 records and 256 KiB. Default logs remain temporary and roughly one-day; multi-day history needs a separate persistent-retention decision. See an internal note.

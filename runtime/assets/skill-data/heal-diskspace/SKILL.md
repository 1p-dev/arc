---
name: heal-diskspace
parent: heal
description: "Operator-led recovery when disk space is critically low or the hard low-disk safeguard has stopped agent work. Stops ordinary work, asks whether recovery belongs in this chat or a dedicated chat, waits for explicit authorisation, then uses fresh resource readings and narrowly safe cleanup actions until the shared safeguard clears. Never deletes user data without item-specific approval."
tier: core
tags: [heal, disk, storage, safeguard, recovery, operator-gated]
metadata: { "player-one": { "emoji": "💾" } }
---

# Heal Disk Space

The platform force-loads this skill on the configured default agent while the hard low-disk safeguard is active. The safeguard has already stopped other agent-owned work so the remaining space is reserved for one operator-led recovery.

## Operator gate

If the operator has not explicitly authorised diagnosis in this chat:

1. Stop the ordinary task immediately.
2. Say that the low-disk safeguard stopped agent-owned work to protect the remaining space.
3. Recommend a new dedicated recovery chat, but ask whether to diagnose there or continue here.
4. Wait. Do not call diagnostic or filesystem tools, inspect paths, or delete anything before the answer.

Authorisation is chat-specific. A message that explicitly says to diagnose or free space in this chat is sufficient. The first message sent by the in-app **Free disk space** action also counts because it states that the operator opened and authorised that recovery chat. If the operator chooses a new chat, do nothing further in the current one.

## Recovery surface

- `oc_resource_status({ refresh: true })` takes a fresh disk reading and returns watched mounts, attribution, and `diskSafeguard` state. Ordinary calls without `refresh` are cached.
- The System paths block identifies the live state and workspace directories. Use those paths rather than assuming a home-directory layout.
- `exec` is available for a targeted `du` check on a candidate named by attribution. Avoid broad whole-filesystem scans while capacity is critical.

Read attribution correctly, because two of its properties decide where to look:

- An entry marked `truncated` (and `atLeast`) was measured by a scan that hit its limit, so its real size is **larger** than the number shown. A truncated entry can outrank an untruncated one that currently looks bigger; confirm with a targeted `du` before ruling it out.
- The attributed entries do not sum to the used figure. Each mount reports the difference as `unmeasuredMiB`, beside `attributedMiB` and `scanComplete`, and the Resources page shows it as **System** or **Other storage** depending on the disk. It is a subtraction, not a category: it is whatever nothing claimed, and it grows with every truncated entry. It is not a location, so there is nothing in it to delete. A large leftover share on a disk that should hold only Player One's data means a category is under-reported, not that the machine's own files grew.

An entry marked `unreadable` (**not measurable** on the Resources page) is a folder the runtime is not permitted to read -- sandbox homes are root-owned with per-principal private directories, so its size can never be reported and its bytes are counted under that leftover. Do not try to `chmod` or `sudo` your way into it, and do not treat it as reclaimable: it holds other principals' work.

Categories come from the instance's own directories, so an unfamiliar label is a real directory under the state dir or the config home, not an error. `tools` (package-manager and toolchain caches: npm, uv, pip, dotnet) is frequently the largest genuinely reclaimable category and is the clearest candidate for the confirmed-cache rule below; `sessions`, `workspace` and `databases` are user data and are not.

The early disk-pressure system has already attempted its bounded maintenance before escalation. Do not blindly repeat history rollup, cron pruning, or WAL work.

## Once authorised

1. Take a fresh baseline with `oc_resource_status({ refresh: true })`. Record the affected mount, free percentage, safeguard episode, and largest attributed paths.
2. Verify only the leading cleanup candidate with a targeted same-filesystem size check.
3. After every safe cleanup action, immediately call `oc_resource_status({ refresh: true })` again. Report the before and after free space.
4. Repeat one action at a time. If every watched mount is at least 5% free but the safeguard is still active, request another fresh status reading instead of deleting more; release requires two consecutive healthy samples.
5. Stop as soon as `diskSafeguard.active` is false. Summarise what was removed, what was deliberately preserved, and which cancelled work the operator may want to restart later.

Safe without further approval means confirmed platform cache entries, clearly expired rotated logs under an existing retention rule, or unambiguous temporary files. Ask before touching anything whose ownership, retention, or reproducibility is unclear.

Never delete source trees, documents, current transcripts, configuration, skills, live databases, or agent work products without item-specific operator approval. Do not run SQLite `VACUUM` at final capacity; it needs working space and blocks writers. Do not spawn subagents, restart jobs, or combine several cleanup actions into one command while the safeguard is active.

If a watched mount is unreadable, the status is stale, or no safe candidate can create enough headroom, stop and tell the operator exactly what remains. Unknown health never counts as recovery.

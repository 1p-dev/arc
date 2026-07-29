---
name: hosting-storage-safety
parent: nano-hosting
description: Run the mandatory disk-capacity preflight before software installation or any potentially large or unknown-size download, clone, extraction, model or dataset fetch, container pull, build or bulk file generation on a hosted Easy instance.
tier: deferred
tags: [hosting, disk, storage, download, install, capacity, safety]
metadata:
  openclaw:
    emoji: "💽"
disable-model-invocation: true
---

# Hosted storage preflight

The goal is to prevent user-directed work from filling a hosted filesystem and breaking config, transcripts or databases.

## Available checks

- `oc_resource_status` reports monitored mount usage and current disk pressure.
- With `exec`, use `df -Pk` on the nearest existing parent of every destination, temporary, cache, extraction and build path. Use source metadata, package dry-runs, archive listings and `du` to establish and verify sizes.
- If neither route can prove capacity, do not start the operation.

## Required gate

1. Identify every affected filesystem. Downloads, package caches, temporary files, extracted trees, container layers and final output may land on different mounts.
2. Calculate credible **peak additional space**, not final installed size. Count the download, expanded contents, caches, temporary copies and build output at the same time. For compressed archives, use the expanded size; if it cannot be bounded, do not extract it.
3. For each filesystem, calculate `projected free = available space - peak additional space`. Refuse unless projected free space is strictly greater than all three margins: **2 GiB**, **1% of that filesystem's total capacity**, and **25% of the operation's peak additional space**. This keeps the operation from consuming the final 80% of real free space while preserving an absolute platform reserve and staying above Easy's 1% emergency safeguard on large volumes.
4. Treat 80% used as an elevated-pressure warning, not a refusal by itself. Base the decision on measured bytes and the calculation above. For example, a 100 GiB filesystem with 15 GiB available and a credible 0.5 GiB pull peak has 14.5 GiB projected free and a 2 GiB required margin, so it passes even though usage will exceed 80%.
5. Unknown size, unknown destination, unreadable capacity or an active emergency disk safeguard is a refusal until the uncertainty is resolved, the scope is reduced or capacity is added.
6. Recheck before extraction or installation and after each material phase. Stop if actual growth invalidates the estimate.
7. Remove generated temporary installers and caches when they are no longer needed. Never delete user files to make room without explicit approval. If the instance is already under pressure, load `resource-guard`.

Offer a smaller, streamed or external-storage approach when the gate fails. Never split an operation into smaller commands merely to evade the peak-space rule.

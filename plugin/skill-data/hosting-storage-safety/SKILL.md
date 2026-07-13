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
3. Do not start unless every affected filesystem will remain below **80% used at peak**. This is Easy's default elevated-pressure boundary. Unknown size, unknown destination, an existing non-OK disk state, or less than 20% projected free space is a refusal until the scope is reduced or capacity is added.
4. Recheck before extraction or installation and after each material phase. Stop if actual growth invalidates the estimate.
5. Remove generated temporary installers and caches when they are no longer needed. Never delete user files to make room without explicit approval. If the instance is already under pressure, load `resource-guard`.

Offer a smaller, streamed or external-storage approach when the gate fails. Never split an operation into smaller commands merely to evade the peak-space rule.

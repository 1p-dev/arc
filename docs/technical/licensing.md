# Licensing

This page records the licence each part of the repository declares, what the licence of the upstream project the runtime is forked from asks of a redistributor, and the third-party components the repository's licence audit marks as notable.

Nothing here is legal advice. A licence appears on this page only where a file in the repository declares it: a `LICENSE` file, the `license` field of a package manifest, a licence header in a source file, or a lockfile entry. Where no file declares one, the table says so rather than inferring it.

## What each part declares

| Part | Path | Licence declared | Declaring file |
|---|---|---|---|
| The runtime | `runtime/` | MIT | `runtime/LICENSE` (the full MIT text) and `runtime/package.json`, which sets `"license": "MIT"` on the package named `easy` |
| Bundled extensions | `runtime/extensions/` | None | 82 extension directories, 75 of them with a `package.json`, and none of those manifests carries a `license` field |
| Shipped skills, skill data and template packs | `runtime/assets/skills/`, `runtime/assets/skill-data/`, `runtime/assets/templates/packs/` | None | No `LICENSE` file and no `license` key in any skill or template front matter. The one exception is the vendored `prose` skill listed below |
| Web UI | `ui/` | None | `ui/package.json` carries no `license` field and is marked `"private": true` |
| Flowdown library | `flowdown/` | None | `flowdown/runtime/js/package.json` carries no `license` field and is marked `"private": true` |
| Document service | `services/player-one-docs/` | None | `services/player-one-docs/package.json` carries no `license` field |
| OAuth relay | `services/relay/` | None | `services/relay/package.json` carries no `license` field |
| Search indexer | `services/search-indexer/` | None | `services/search-indexer/package.json` carries no `license` field |
| Vault | `services/vault/` | None | Go module, and `services/vault/go.mod` declares no licence |
| Voice bot | `services/voice-bot/` | None | Python service with `requirements.txt` only, and no manifest that declares a licence |
| The `claw` coding CLI | `services/claw-code/` | None in this repository | A git submodule recorded in `.gitmodules`, pointing at `https://github.com/ultraworkers/claw-code.git`. Its licence is declared in that repository, not this one, and the licence audit does not cover it |
| Test harness and repository tooling | `tests/`, `scripts/`, `plugin/` | None | No `LICENSE` file, and the manifests carry no `license` field |

The repository root carries `LICENSE`, the MIT licence for Player One itself (copyright 2026 Player One), and `NOTICE`, which names the projects Player One is derived from or built on and where their notices live. There is no `THIRD-PARTY-LICENSES` file. The other tracked licence files are `runtime/LICENSE`, `runtime/extensions/open-prose/skills/prose/LICENSE` and `ui/src/lib/pipecat-ws/LICENSE`.

Two files in the pinned tree state different things and are best read together. `runtime/package.json` declares `"license": "MIT"` for the package that contains the fork and the platform's changes to it. The licence section of `runtime/README.md` states that the upstream project is MIT-licensed, that its licence and copyright notice are preserved in `runtime/LICENSE`, and that modifications made for the Player One platform are proprietary and not published under an open-source licence.

## The upstream licence and what it requires

`runtime/LICENSE` is the MIT licence. Its copyright line reads:

> Copyright (c) 2025 Peter Steinberger

The grant and the condition, as the licence text states them:

> Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

The licence then disclaims all warranties and limits the liability of the authors and copyright holders, in the standard MIT wording. Read `runtime/LICENSE` for the full text; the paragraphs above are quoted from it and are not a summary of its effect.

`runtime/README.md` names the upstream project and states that the notice must travel with this code wherever it is copied or distributed, including published container images.

## Pi, the embedded runner

Every agent turn executes on the Pi packages (`@earendil-works/pi-ai`, `pi-agent-core`, `pi-coding-agent` and `pi-tui`), declared in `runtime/package.json` at version 0.82.0, MIT licensed, by Mario Zechner and contributors, from [github.com/earendil-works/pi](https://github.com/earendil-works/pi). Two of them carry source patches recorded under `runtime/patches/` and applied at install. `NOTICE` credits the project; the package manifests declare the licence.

## Vendored third-party source in the tree

These files were copied into the repository from other projects and carry their own notice.

| File or directory | Component | Licence | Declared in |
|---|---|---|---|
| `ui/src/lib/pipecat-ws/frames.ts` | Protobuf frame definitions from `@pipecat-ai/websocket-transport` v1.6.1 | BSD 2-Clause, copyright 2024-2026 Daily | `ui/src/lib/pipecat-ws/LICENSE` |
| `runtime/extensions/open-prose/skills/prose/` | The OpenProse skill pack | MIT, copyright 2025 OpenProse | `runtime/extensions/open-prose/skills/prose/LICENSE` |
| `runtime/src/auto-reply/reply/export-html/vendor/highlight.min.js` | Highlight.js v11.9.0 | BSD-3-Clause | The licence header at the top of the file |
| `runtime/src/auto-reply/reply/export-html/vendor/marked.min.js` | marked v15.0.4 | MIT, copyright 2011-2024 Christopher Jeffrey | The licence header at the top of the file |

## Dependencies the audit flags

`ops/docs/LICENSE-AUDIT.md` is the repository's dependency licence audit, dated 4 March 2026. It covers two dependency trees as they resolved on that date.

| Tree | Packages | Licences counted | Copyleft found |
|---|---|---|---|
| Web UI | 775 | 667 MIT, 35 ISC, 33 Apache-2.0, 15 BSD-2-Clause, 10 BSD-3-Clause, 3 BlueOak-1.0.0, 2 Apache-2.0 AND MIT, 5 other permissive | None |
| Runtime | 661 | 436 MIT, 104 Apache-2.0, 60 ISC, 22 BSD-3-Clause, 15 BSD-2-Clause, 12 BlueOak-1.0.0, 11 other permissive | 1 LGPL-3.0-or-later, 1 GPL-3.0 |

The audit records no AGPL or SSPL dependency in either tree. Its per-licence rows do not sum to the totals it states: the UI rows add to 770 against 775, and the runtime rows to 662 against 661.

These are the packages it marks as notable, with the licence names as the audit gives them.

| Package | Licence in the audit | Where it enters | State in the current tree |
|---|---|---|---|
| `@whiskeysockets/libsignal-node@2.0.1` | GPL-3.0 | A transitive dependency of `@whiskeysockets/baileys`, which the WhatsApp channel extension `runtime/extensions/whatsapp/` depends on | The extension now pins `@whiskeysockets/baileys` at `7.0.0-rc14`, and `runtime/pnpm-lock.yaml` resolves `libsignal@6.0.0` beneath it. No file in the repository declares a licence for that package: pnpm lockfiles carry no `license` fields |
| `@img/sharp-libvips-linux-x64@1.2.4` | LGPL-3.0-or-later | A prebuilt native binary beneath `sharp`, declared in `runtime/package.json` at `^0.34.5` | `runtime/pnpm-lock.yaml` still resolves `@img/sharp-libvips-linux-x64@1.2.4` |
| `jszip@3.10.1` | MIT OR GPL-3.0-or-later | Declared in `runtime/package.json` and reached from the UI tree | `ui/package-lock.json` declares `"license": "(MIT OR GPL-3.0-or-later)"` for it |
| `xlsx@0.18.5` | Apache-2.0 | Declared in `ui/package.json` | `ui/package-lock.json` declares `"license": "Apache-2.0"`. The audit notes this is the last open-source release of the package before it was relicensed, and that it receives no security patches |
| `duck@0.1.12` | BSD-2-Clause | A transitive dependency in the UI tree | `ui/package-lock.json` declares `"license": "BSD"` |

Two of the audit's four action items can be checked against the tree, and both are still open: `xlsx@0.18.5` is the version `ui/package.json` declares, and no `THIRD-PARTY-LICENSES` file exists anywhere in the repository.

## Where the audit and the files disagree

The audit predates the current tree, so read the files first where the two differ.

- The audit names `@whiskeysockets/libsignal-node@2.0.1`. `runtime/pnpm-lock.yaml` resolves `libsignal@6.0.0`, a differently named package at a different major version, and no file in the repository declares its licence.
- The audit records `duck@0.1.12` as BSD-2-Clause, confirmed from that package's own `LICENSE` file and missing from its `package.json`. The entry in `ui/package-lock.json` now carries `"license": "BSD"`.
- The audit is written against the names in use in March 2026, so it uses the upstream project's name where this documentation says the runtime, and Player One plugin for code that has since moved into `runtime/src/`.

## Raising a licensing question

Open an issue on the repository. No file in the tree names another route for licensing questions: `runtime/SECURITY.md` and `runtime/CONTRIBUTING.md` are upstream files carried through the fork and they route to the upstream project and its own channels, not to this repository.

## Related

- [Heritage](heritage.md), where the runtime came from and what that means for compatibility.
- [Repository layout](architecture/repository.md), for what each directory in the table above holds.
- [Services](services/README.md), for the five deployables and the `claw` submodule.
- [Plugin SDK and extensions](runtime/plugins-and-extensions.md), for how a bundled extension such as the WhatsApp channel is packaged and loaded.
- [Conventions and contributing](develop/contributing.md), for how changes reach this repository.
- [Self-hosting](operate/self-hosting.md), for what a published image contains.

## Trademarks

The Player One name, logo and wordmark are trademarks of Player One, and the MIT licence does not grant them. The repository root's `TRADEMARKS.md` says what may be done without asking (truthful compatibility claims, unmodified redistribution, services described as such, writing and community events) and what needs written permission, chiefly shipping a modified build under the Player One name.

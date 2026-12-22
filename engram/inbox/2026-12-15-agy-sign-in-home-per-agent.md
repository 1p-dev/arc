# A sign-in home per Antigravity agent: how the key moved from computer to (computer, home), and its traps

**Date:** 15 Dec 2026
**Scope:** `runtime/src/canon/machine-sign-in.ts`, `runtime/src/acp/harness-client/place/sign-in-home-env.ts`, `runtime/src/gateway/harness-pool/sign-in-home-store.ts`, `runtime/src/agents/agent-harness/{store,creation,update}.ts`, the machine sign-in, quota, probe and re-auth modules, `runtime/extensions/google-antigravity/antigravity-sign-in.ts`

## What it is

`agent_harness.sign_in_home` (null by default) is one folder name under the home of the account Sidekick runs as on the agent's computer. A harness on its own sign-in (Antigravity) then runs its CLI with `HOME` set to that folder, so each home keeps its own sign-in, settings and conversations, and several sign-ins live on one computer while the agents share the same checkouts. `GIT_CONFIG_GLOBAL` and the XDG folders stay the account's own, so git, gh and the package stores keep working. `PATH` and the CLI's path are still found from the account's real home.

## Decisions

- **The account's own home keeps its old id** (`<provider>:<nodeId>`), so existing accounts, rests, pool entries and caches keep working with no migration. A home of its own is `<provider>:<nodeId>~<home>`. The separator is `~` because node ids may contain `:` (`machines/validate.ts` `NODE_ID`), and neither a node id nor a home name may contain `~`. `nodeIdOfMachineSignInProfile` still returns only the node id; `machineSignInTargetOfProfile` returns both.
- **The home rides on the computer object** (`AcpRuntimeComputer.home` → `plan.computer` → the hook's `computer.home`), so the plugin hook and the turn-time rest needed no new parameter, only a wider type. The hook context's `readAccount`, `accountState` and `readMachineQuota` take a `{ nodeId, home? }` target.
- **For the probe and re-auth, a home is a store**, `home:<name>`, labelled `Home ~/<name>`. Their caches were already keyed by `(harness, nodeId, storeId)`. Store ids are lower-cased everywhere else; a home's name keeps its case, since `~/Agy2` and `~/agy2` are two folders.
- **A home no agent uses is never read**: quota targets and probe stores come from agent rows. A stored account in such a home is shown on the Machines summary but not polled, and re-auth refuses a home no agent of that harness on that computer uses.
- **Windows is refused** at setting time (from the pairing's last platform), at session start and in every read: the Windows build keeps one isolated file store.

## Traps found while building it

- **The credential must carry `home`.** The auth store loader drops a `machine` entry whose id doesn't equal the id its fields rebuild (`machineSignInIdMatches`). Without `home` on the credential, a home account vanishes on the next load.
- **The session handle must carry `home`.** Handles persist the computer in session metadata (`acp/harness-client/handle.ts`). A decode that dropped `home` would reopen a resumed session in the account's own home, on the wrong Google account. A computer whose stored home is no valid name now decodes as no computer, never as the default home.
- **The UI quota lookup falls back to the node id** (`lookupSignInQuota`: `${nodeId}:${storeId}`, else `nodeId`). A home row with no quota row of its own would show the default home's quota. `harnesses.quota.get` therefore returns one row per home in use, with the same `home:<name>` store id the probe uses.
- A change of home ends the agent's sessions (reason `sign-in-home-changed`). The old conversation stays in the old home, where agy keeps it, and can't be loaded from the new one.

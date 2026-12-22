---
created: 2026-07-12
updated: 2026-09-30
---
# Paired device identity

The paired-device store contains both user devices and internal gateway identities. Browser rows appear when a browser loads the Player One UI and opens its gateway WebSocket, while the canonical internal CLI identity lives at `<state>/identity/device.json` and supports local gateway/coordinator operations. User-device management must key on **possession of a private key**, never on display name, platform or IP. Full detail: an internal note (`headless browser device identity persistence`).

## What a device is

The control UI stores two linked values in browser `localStorage`:

- `agency-device-identity-v1` — an Ed25519 keypair whose public-key fingerprint is
  the device id;
- `player-one-device-auth` — the gateway-issued token for that device id.

A fresh browser profile therefore creates a fresh keypair and a **new paired device**. The gateway is behaving correctly: different public keys are different revocable devices. See the per-device token history in an internal plan.

## Symptom that prompted this: headless bursts

The Devices page accumulated bursts of `HeadlessChrome on Windows` / `on macOS` entries. These are **control-UI connections made by Playwright automation** (Codex or Claude Code MCP clients) opening the Player One UI from a developer workstation — not the gateway host's built-in browser. The platform in the label identifies the machine running the automation client, not the Player One instance visited. Each fresh `playwright_chromiumdev_profile-*` profile produced a new keypair and a new device.

## Fixes

- **Repo-scoped Playwright profile.** `.codex/config.toml` configures Playwright MCP
  with an explicit, gitignored `--user-data-dir=.playwright-mcp-profile`. The relative path makes the profile workspace-scoped and portable across OSes; browser storage is origin-scoped inside it, so each Player One instance keeps its own stable identity/token and repeated visits reuse them. This applies **only to Codex**; any separate automation runner needs its own stable `--user-data-dir`.
- **Clearer label.** The UI reports Chromium's `HeadlessChrome` brand as
  `Player One Headless Chrome (on <platform>)`. `displayName` is mutable pairing metadata, so a reconnect with an existing identity adopts the clearer name without re-pairing.
- **Inactive bulk action.** The Devices page offers a manual `Inactive 30d` action
  targeting only *other* devices whose latest token activity/approval/creation is over 30 days old; it shows the target count and requires confirmation. The current browser and reserved system identity are excluded by construction. This action originally swept in the canonical gateway identity, whose token had no recent `lastUsedAtMs`; the exclusion is now the server-authoritative reserved flag, not a UI-only activity filter.
- **Reserved gateway identity.** `device.pair.list` marks the canonical
  `<state>/identity/device.json` pairing as `reserved: true`, and `device.pair.remove` and `device.token.revoke` reject that identity server-side. This server authority is the real protection and covers older or alternative clients, not just the current UI. The Devices page pins the same record as `Player One Internal Network / SYSTEM DEVICE / Reserved` without a revoke action, and both individual and bulk revoke paths exclude reserved devices; the UI also inspects a failed pair-removal response before attempting its best-effort sidecar-session cascade. Revoking this identity breaks coordinator sub-agent dispatch because internal loopback clients are then rejected with WebSocket 1008 `device revoked` (revocation also adds the device id to the permanent denylist). The canonical record is easy to misclassify in raw pairing data: it can have no display name, report `clientId: cli` / `clientMode: cli`, and carry no `lastUsedAtMs` while remaining operationally essential. Those fields are never permission to revoke it. Full detail: an internal note (`reserved gateway device revocation guard`).

## September 2026 device lifecycle

Current device identity remains possession of the keypair. `machineId` is a 64-lowercase-hex advisory that detects a reinstall or duplicate key on the same hardware; it never authenticates, routes or auto-approves. At approval, `replace: true` retires same-machine old keys by default, closes their live connections, revokes their renewal keys and keeps the operator label on the new row. `replace: false` preserves deliberate multiple profiles.

Pairings now stamp last connect and disconnect, and calculate `connected`, `stale` (14 days, never-connected rows from creation) and name-clash state at read time. **Forget** removes a row so its key can pair again; **revoke** adds the key to the permanent denylist. These are intentionally separate verbs. The reserved internal device is protected from replacement, stale sweeping and removal. `label` is the human-facing name throughout prompts and device views; `displayName` remains the computer's diagnostic answer.

A reconnecting node has an old and new socket briefly. Registry deletion and disconnect stamps must prove the closing socket still owns the current node; otherwise an old close can erase the live session. Full details are in `events/2026/09/2026-09-07-node-reconnect-race-and-sidekick-tool-names.md` and `2026-09-12-pairing-round-replace-forget-stale.md`.

## A pairing is not permission for every turn

`runtime/src/agents/tools/policy/operator-devices.ts` owns `resolveOperatorDeviceDenial` for the operator's paired computers and browsers. Only their own local chats and permitted descendants may reach them. It checks hosted chat (including owner turns in that chat), non-local resource principal, inherited denial, non-owner phone caller and channel stranger. Unreadable hosted/helper state fails closed. A helper's owner flag is not the decision: allowed local work remains allowed through lineage.

Denied work stays denied across team-chat causal chains (`deviceDenial`, first reason retained), immutable helper-session stamps (`operatorDeviceDenial` on subagent/ACP keys), and job records (first denial retained by upsert, including resumed coordinators/workers). The A2A hop guard does not export the local mark. Exec checks before listing a node; denied turns get no nodes tool; explicit node-browser requests refuse and automatic selection remains on managed browsers. Phone turns arrive as webchat, so `telephonyTurn` plus the line's `senderIsOwner` verdict closes the channel-only check's gap. Sidekick prompt lines use this same decider for disclosure as well as execution; see an internal note.

## Internal loopback clients use the canonical identity

Plugin code must use the gateway's standard `GatewayClient` without supplying a separate `deviceIdentity`. The client then loads `<state>/identity/device.json`, uses the current signature protocol and shares the canonical device-token store.

An older plugin loopback client instead created `$HOME/.openclaw/flowdown-runtime-device.json` (or a configured override). Session adoption exposed the problem: the gateway correctly treated that second Ed25519 key as a new `gateway-client` / `backend` device, so approval added another system-looking `node` row. The helper also served model, provider, routing, onboarding and sub-agent fallback calls, so the fault was central rather than coordinator-specific.

The retired identity is cleaned once, from plugin boot, after the replacement client is loaded. The migration:

- resolves the canonical state directory independently of HOME, which covers both
  bare-metal and split-home Kubernetes layouts;
- verifies that the stored private key derives the public key and claimed legacy
  device id;
- removes or rejects only that exact non-canonical pairing, then removes the legacy
  key file;
- preserves the pairing if the legacy file contains the canonical key;
- writes its marker below `<state>/migrations/` so subsequent boots do no work.

The cleanup belongs to plugin boot, not an independently deployable gateway startup: this ensures a release cannot delete the legacy key while an older plugin still needs it. New production loopback clients must not own another gateway keypair. Test and debug scripts may use isolated keys, but they are not shipped tenant runtime paths.

### Canonical pairing is reconciled at gateway boot

The canonical key is shared by several internal `GatewayClient` call paths. One older plugin path advertised `platform: node`, while the standard client advertised the actual host platform, such as `linux`. Platform was pinned on the paired record, so the same key alternated between metadata-upgrade requests and coordinator spawning failed with WebSocket 1008 `pairing required`. Multiple worker threads only opened parallel connections; they did not create another gateway or identity.

Gateway boot now reconciles that same `<state>/identity/device.json` fingerprint before plugins can start work. It ensures the pairing and operator access, restores only this reserved fingerprint from stale revocation or deletion, clears its stale pending requests, preserves a current or cached token, sets the stable display name `Player One Internal Network`, and leaves platform/device family unpinned. This runs on every boot, so it covers fresh and upgraded tenants and safely repairs later state damage.

The handshake applies the same rule: platform and device family remain approval-bound for user devices, but are diagnostic for the shared canonical internal identity. This does not auto-pair arbitrary loopback devices. The Devices API always renders the reserved fingerprint under its stable name and omits caller-specific host metadata, so this is the existing reserved card, not a new device.

### Rollout validation

The one-time migration that retired the pre-canonical loopback identity was deleted on 2026-08-28, once the whole fleet had passed the release that introduced it (v0.3.73). What keeps the invariant now is the every-boot reconciliation described above, not a marker: it runs on every boot, on fresh and upgraded tenants alike, and repairs later state damage. A tenant that still carries the old `canonical-loopback-device-v1.done` marker file is simply carrying an orphan; nothing reads it.

To validate the identity behaviour after a boot:

1. Confirm the canonical device remains paired and reserved, with no stale pending
   request against its fingerprint.
2. Confirm the existing reserved card is named `Player One Internal Network`.
3. Run session adoption and coordinator sub-agent spawning twice, then with parallel
   workers. All calls must succeed without creating a pairing request or another system device.

The first canonical-client change reached the bare-metal development host without the required repeated-spawn check and exposed the `node`/`linux` metadata conflict. The boot reconciliation and metadata-unpinning change was then deployed to the bare-metal development gateway. After restart, the previously blocked job resumed, its coordinator connected, and multiple workers ran in parallel without another pairing request. Bare-metal validation is complete; Kubernetes tenants still need the normal release rollout.

## Rejected: boot migration that deletes by label

A startup migration to remove records by legacy desktop-automation label was built (resolved the state root via `resolveStateDir()`, backed up `paired.json`, revoked matching devices, wrote a one-time marker) and **rejected before release**. Session and device-timestamp correlation showed the `HeadlessChrome on Windows` records were legitimate development automation clients; deleting them by label would revoke real clients. Stale devices are therefore an explicit operator choice in the Devices page, not a boot migration.

**Rules:** do not deduplicate devices by display name, platform or IP; do not issue a shared server-side headless identity (those values do not prove possession of the private key and would weaken per-device revocation). Infer staleness only from the per-device last-used timestamp, always excluding the current browser. Never infer that every entry in `devices/paired.json` is a browser: the store also holds the canonical gateway identity, which is infrastructure and must remain paired. Any future bulk device maintenance must key on a server-authoritative protected/reserved classification, not on UI filtering or activity timestamps alone.

## Two browser paths with different storage behaviour

- The managed `oc_browser` service reuses one named browser profile below
  `CONFIG_DIR/browser/<profile>/user-data`. It stays warm across sessions and stops on browser-server/gateway shutdown. That profile is intentional user state (logins, cookies) and must **not** be age-deleted; deployments must keep the effective config dir on durable storage.
- The tenant Playwright skill can `chromium.launch()` directly. Without a `userDataDir`
  or `launchPersistentContext()`, Playwright creates a temporary profile and removes it on `browser.close()`. On Kubernetes any crash residue is under the pod's ephemeral `/tmp` and disappears on restart rather than accumulating on the PVC.

`oc_browser` and `web_search` are unrelated to paired UI devices: `oc_browser` controls Chromium on the gateway/sandbox/node, and `web_search` can use the Brave Search API without launching a browser. Read-only audits of bare-metal and k8s deployments found no per-run profile accumulation; `~/.cache/ms-playwright` holds downloaded browser binaries (a package-cache concern), not identities.

## Live validation still owed

An instance running older UI cannot validate the persistent profile change. A valid test runs the changed Playwright client against the same instance twice, then confirms the device id is unchanged while its last-used timestamp advances.

## History

- 2026-07-16 -- Folded in the reserved gateway device revocation guard. Named the
  server-authoritative RPCs (`device.pair.list` marking `reserved: true`, `device.pair.remove` / `device.token.revoke` rejecting the identity), recorded the raw-pairing misclassification gotcha (`clientId: cli` / `clientMode: cli`, absent `lastUsedAtMs`), the `Inactive 30d` permanent-denylist incident, the `devices/paired.json` framing, the sidecar-session cascade check and the server-authoritative classification rule. Full detail: an internal note (`reserved gateway device revocation guard`).

## Related

- an internal plan (planning), `ui/src/pages/Devices.tsx`
- [[coordinator-agent]] -- loopback sub-agent dispatch that the reserved identity protects
- an internal note -- durable per-user state principle

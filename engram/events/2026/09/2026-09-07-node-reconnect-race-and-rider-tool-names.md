# A late socket close deleted the live node session, and three skills named the wrong tool

Date: 2026-09-07. Two follow-ups from the live rider probe suite.

## 1. `oc_nodes` reported a connected computer as offline (once in three runs)

`nodes devices` called the live, Full-access dev-pc `kind: node-host, connected: false`
with a `lastSeen` from its pairing record, while the machine was connected and answering.
It self-healed on the next reconnect, which is why it only showed up in one run of three.

### The cause

`NodeRegistry` (`runtime/src/gateway/node-registry.ts`) keeps two maps: `nodesById` and
`nodesByConn`. `unregister(connId)` looked up the node id for that connection and then
deleted `nodesById[nodeId]` **unconditionally**, without checking that the entry it was
about to delete belonged to that connection.

A reconnecting companion arrives on a NEW socket while the old one is still half-open. The
gateway only learns the old connection is dead when the ping timeout or the RST lands, and
that can be long after the new hello has completed. Between those two moments one node id
has two connections, and `register` had already overwritten `nodesById[nodeId]` with the new
session while leaving `nodesByConn[oldConnId]` in place. The old socket's close then ran
`unregister(oldConnId)` and deleted the session the reconnect had just written.

Everything downstream follows from that one deletion:

- `node.list` (`runtime/src/gateway/server-methods/nodes.ts`) unions the pairing store with
  `listConnected()`. With the node gone from the registry the row falls back to the paired
  entry: `connected: false`, `caps: []`, no `connectedAtMs`.
- `buildSidekickDeviceList` (`runtime/src/agents/tools/nodes-tool.devices.ts`) reads that row
  honestly. Empty caps mean no `sidekick.mode:*`, so `kind` is `node-host` rather than
  `sidekick`, and `lastSeen` falls back to the pairing stamps. Both layers are correct;
  the registry lied to them.
- `teardownNodeConnection` also ran `removeRemoteNodeInfo`, `nodeUnsubscribeAll` and
  `clearInstanceOverviewNodeWatcher` against the LIVE node, so the reconnected computer lost
  its remote bin inventory, its chat subscriptions and its overview watch too.

`invoke` reads `nodesById` as well, so during the window the machine was also
`NOT_CONNECTED` to the exec path, not merely mislabelled in the listing.

### The fix

Two guards, both about connection ownership rather than node identity:

- `unregister` returns null when `nodesById[nodeId].connId` is not the closing connection, and
  deletes nothing. `teardownNodeConnection` already treats null as "this connection had no
  node", so the rest of the teardown is skipped for free.
- `register` drops the superseded session's `nodesByConn` row when it displaces one, so a
  socket that never closes cannot leave a mapping pointing at a node id it no longer owns.

The pending-invoke rejection loop now only runs for the owning connection, which is also
right: invokes issued after the reconnect were sent to the new socket.

Pinned in `runtime/src/gateway/node-registry.test.ts` (new file; the registry had no direct
test). Three of its five cases fail against the old code, including one that rebuilds a
`node.list`-shaped row from `listConnected()` and asserts `connected: true` with
`sidekick.mode:full` still in caps.

Not proven, and worth remembering as a separate possibility: caps are taken from the connect
frame, so a companion that declares its mode later than connect has a window where it is
connected with no `sidekick.mode:*` and the listing calls it `node-host`. That window produces
`connected: true`, not the `connected: false` the probe saw, so it is not this incident.

## 2. The rider skills named the tool `nodes`, not `oc_nodes`

The registered tool id is `oc_nodes` (`runtime/src/agents/tools/registry/catalog.ts`).
`desktop-router`, `sidekick-use` and `sidekick-setup` all called it `nodes`, so every
desktop request paid a `tools_load {tools:["nodes"]}` -> unknownTools -> `tools_search` round
trip before it could do anything. Renamed to `oc_nodes` throughout, matching how `vault-use`
names `oc_vault`. Action names are unchanged, and `exec` was already correct (that tool really
is registered unprefixed).

Still stale, same defect, not touched here: `cron-scheduling` names the owner-only tools as
`cron`, `gateway` and `nodes` in two places. `gateway` is right; `cron` and `nodes` are
`oc_cron` and `oc_nodes`. Those are prose lists rather than call instructions, so they cost a
wrong guess rather than a guaranteed round trip.

`runtime/assets/skills-index.json` is generated and gitignored, so the rename needs no
committed index change. Rebuild locally with
`node --import tsx runtime/scripts/build-skills-index.mjs`.

# Named remotes in child mode: the gateway keeps its own rclone.conf (2026-09-13)

Lane `rclone-child-named-remotes`, branch `lane/rclone-child-named-remotes`, closing the one gap
an internal note left open: in child mode only Google
Drive worked, because Drive is configless and every other provider is a named remote whose token
lived in the daemon's config file on a volume the gateway container cannot see.

## What shipped

`runtime/src/workspaces/rclone-config.ts` is the whole of it: an INI parse and render, an atomic
owner-only write behind one in-process lock, a permissions check, a one-time import of the legacy
config and a one-time import of the legacy bisync listings. `sync.ts` picks the file-backed path
wherever it used to pick an rc endpoint for a named remote -- `config/create`, `config/delete`,
`config/dump`, `operations/list`, `operations/size`, `operations/mkdir` -- and the daemon path is
untouched where a daemon is reachable.

## What the build turned up

- **The runner-mode probe is contagious.** Adding `resolveRcloneRunnerMode()` to `createRcloneRemote`
  and `rcloneRemoteConfig` flipped two existing daemon-path suites into child mode: they stub
  `RCLONE_RC_URL` and a `fetch` that throws on anything it does not recognise, and the probe's
  `core/version` is exactly that, so "unreachable" came back and the suite silently changed what it
  was testing. A suite that means the daemon has to pin `WORKSPACE_SYNC_RCLONE_MODE=daemon`, and
  every function that gains a mode branch is a suite that has to be re-read.
- **`config_is_local` is not a backend option.** It exists to tell the rc endpoint's interactive
  config machinery not to bind a local auth webserver. Writing it into the file would be cargo; it is
  dropped on the file path and kept on the rc path.
- **The token round trip is a first-`=` split.** An rclone token value is JSON and contains `=` in
  base64 padding. Splitting a config line on every `=` truncates every token in the file, and the
  failure appears much later as an unusable remote, not as a parse error.
- **Refresh needs no code.** rclone given `--config=<path>` saves a refreshed OAuth token back into
  that file itself. What it does not do is guarantee the mode afterwards, so the mode is re-asserted
  after every child run that used the config, and a file found group or world readable is refused by
  name rather than quietly fixed -- a `chmod` that hides the fact that something else set it is worse
  than a refusal an operator can act on.
- **An import marker has to survive a disconnect.** The condition "own config is empty" is not
  sufficient on its own: a customer who disconnects their only remote is back to an empty config, and
  without the marker the next boot would import the legacy file again and resurrect the account they
  removed. The marker is the guard; the empty-config check only decides whether the first import is
  wanted at all.
- **Older listings must never win.** The bisync cache import copies only pairs with no local listing.
  Overwriting a listing the child has already written with the daemon's older one makes bisync read
  the difference as a change and propagate it, which is the one way a "carry the state over"
  convenience could delete a customer's files.
- **Lock files are not state.** A `.lck` on the legacy volume belongs to a daemon that is gone; only
  `*.path{1,2}.lst*` is copied.

## Tests

`platform-tests/unit/workspace-sync-rclone-config.test.ts` (writer, permissions, both imports) and
`platform-tests/unit/workspace-sync-named-remote-child.test.ts` (a Box account connected through the
real OAuth callback, then browsed, sized and synced against a fake rclone, then disconnected; plus
the legacy import end to end). Box is the one OAuth provider with no `remoteParams` hook, so a
connect is one token exchange and the test is about the config file rather than a provider's quirks.
Two assertions there are worth keeping: the token never appears in an argv (a command line is
world-readable in `/proc`), and no fake rclone has run at the point the connect is finished.

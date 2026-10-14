# The canon: one owner per fact

Where the single source of truth for each path, name and constant lives, and how to add one without breaking the rule.

## The rule

`runtime/src/canon/` holds one file per fact: where a tree is, what an environment variable is called, which failure reasons mean what. Each module owns exactly one, its header states which, and everything else imports it. Nothing in the directory creates anything: the resolvers answer where a thing would be, the writer that owns it creates it.

A copy that cannot import the owner still has to agree with it. The container boot script `ops/deploy/docker-setup.mjs` runs before any TypeScript exists and the web UI is on the far side of the wire, so each carries a parity test in the canon directory that fails the build when it drifts. A knowing difference is pinned as a difference, so closing it is a deliberate change.

Two derived rules do most of the work. **Never derive one root from another:** Player One keeps two roots on purpose and they coincide only on a single-machine install, so there is no blanket resolver and you pick the root the artefact actually lives in. **Never `os.homedir()` and never a hardcoded root:** a path that works on one layout proves nothing about the other.

Not every fact is a path. The same terms cover the environment-name pairs (`env-names.ts`), the availability verdict (`availability.ts`), the failure-reason policy (`reason-policy.ts`) and the channel-id vocabulary (`channel-ids.ts`), with `RULES.md` as the prose contract for the availability family. The model and voice facts sit there too: the account kinds API, Subscription and Included (`account-kind.ts`, with a parity-tested copy in the web UI), Player One Provider as the voice-only provider (`player-one-voice.ts`), the order the thinking level resolves in (`thinking-precedence.ts`), and the voice words that are not model ids, among them the socket each provider's live calls speak over (`voice-speech-models.ts`). So does everything an agent may put in a chat card (`a2ui-chat-catalogue.mjs`, see [UI cards](../subsystems/ui-cards.md)).

## Why it exists

The rule is two failures restated. In June 2026 a plugin resolved its database path from `os.homedir()` where the runtime read `PLAYER_ONE_STATE_DIR`, so the orchestration database landed in a different tree from everything else the runtime persists; in August 2026 two config writes went to a same-named file under the config home that the runtime never reads, and both failed silently.

## The two roots

| Root | Resolved from | Holds |
|---|---|---|
| State directory | `PLAYER_ONE_STATE_DIR`, else the config home | The live config file, per-agent registration, sessions and transcripts, every database |
| Config home | An existing older-named home directory, else `~/.1p`, under the effective home (`PLAYER_ONE_HOME`, else `HOME`) | Workspaces, synced and custom skills, skill data, agent templates, extensions, the canonical auth store |

On a fresh single-machine install both are `~/.1p` and the live config is `~/.1p/1p.json`. Where state is a mounted volume, `PLAYER_ONE_STATE_DIR` points at it and the roots diverge: the config file moves with the state directory, the workspaces and skill trees do not. A file with the config's name under the config home is then not the live config, and writing to it does nothing.

The resolvers answer the older directory and file names on an upgraded install, by design. [Configuration](configuration.md) carries the note for upgraders.

## The resolver families

Exported from `runtime/src/canon/paths.ts` unless the row names another module.

| Fact | Exported function | Hangs off | Consumed by |
|---|---|---|---|
| State directory | `resolvePlayerOneStateDir`, `playerOneStatePath` | Itself | Every store of runtime state |
| Live config file | `resolvePlayerOneConfigPath` | State directory | Config load and every write |
| Config home | `resolvePlayerOneConfigHome`, `playerOneConfigHomeUnder`, `playerOneConfigHomePath` | Effective home | The trees below |
| Agent state | `resolvePlayerOneAgentsDir`, `resolvePlayerOneAgentDir` | State directory | Registration, sessions, transcripts |
| Workspaces | `resolvePlayerOneWorkspacesDir`, `playerOneWorkspaceDir`, `playerOneWorkspaceStatePath`, `resolvePlayerOneWorkspaceBase` | Config home, or `WORKSPACE_BASE_PATH` | Agent creation, the orchestration scan |
| A workspace as the search service sees it | `toFoldPath` | Workspace base | Anything told to that service or read back |
| Custom skills | `resolvePlayerOneCustomSkillsDir` | Config home | Skills this installation's agents create, kept apart from the bundled `skills/` sync overwrites each boot |
| Canonical auth directory | `resolvePlayerOneCanonicalAuthDir` | Config home | The single-store credential layout |
| Bundled content | `resolvePlayerOneBundledContentDir`, `resolvePlayerOneBundledSkillsDir` (`bundled-content-dir.ts`), `resolvePlayerOneBundledTemplatesDir`, `resolveWorkspaceTemplatesDir`, `resolveAvatarAssetsDir` | `<package root>/assets/<dir>` | Shipped skills, templates, avatars |
| Environment names | `PLAYER_ONE_ENV_ALIASES`, `readPlayerOneEnv` (`env-names.ts`) | Not a path | The resolvers, the boot script, the in-process mapping |

Databases show the pattern in miniature: the canon owns the root, each store owns its filename. `1p.db`, `sessions.db`, `providers.db`, `routing.db`, `usage.db`, `team-chat.db` and `vault.db` sit under the state directory, and `jobs/orchestration.db` has its own owner in `runtime/src/player-one-db/orchestration-store-path.ts`. Durable tools an agent installs go to `PLAYER_ONE_TOOLS` when set, else `<stateDir>/tools`.

Two habits go with them. An existing agent's workspace comes from its registration, never from its id, because it may be custom or shared. And a path from another service is not yours to stat: the same workspace has a different absolute path inside the search service's container, which is what `toFoldPath` translates.

Plugins take the same functions rather than a copy: `runtime/src/plugin-sdk/state-paths.ts` re-exports `resolveStateDir`, `STATE_DIR`, `resolveOAuthDir` and the credential layout as the `player-one/plugin-sdk/state-paths` subpath, one of the seams [Plugin SDK and extensions](plugins-and-extensions.md) covers.

## The tests that enforce it

Every case in the path suites runs on both layouts: a check that passes with the roots merged proves nothing where they are split.

- `paths.test.ts`: each derived tree hangs off the right root, `PLAYER_ONE_HOME` moves the config home and the default state directory with it, and a same-named config under the config home is not the live one.
- `config-path.test.ts`: the resolution order, and a source read of the container boot script with its two known divergences.
- `home-importers.test.ts`: the five places that once built the config home by hand are importers, guarded against the literal returning.
- `dual-names.test.ts`: both spellings of each override reach the same tree, and the preferred-when-present rules hold.
- `player-one-name-aliases-resolution.test.ts`: on an upgraded install the answers are byte-identical to an unmigrated one's.
- `start-sh-env-mapping.test.ts`: the boot script maps exactly the pairs in the table and nothing else.

## Adding a fact

1. Look for an owner first: most new paths are a call to `playerOneStatePath` or `playerOneConfigHomePath`, not a new file.
2. Otherwise add one file owning the fact, with a header saying which fact it is, which root it hangs off and why it is not the other.
3. Convert every old home into an importer or a re-exporter: a surviving copy is the failure the directory exists to prevent.
4. Pin every copy that cannot import, any deliberate difference as a difference, and the derived views to the behaviour they replaced.
5. Test on both layouts, with the effective home moved: that is the axis a hand-built path gets wrong.
6. If plugin code needs the fact, export it as a plugin SDK subpath rather than let a plugin restate it.

## Related

- [Runtime overview](README.md)
- [Configuration](configuration.md)
- [Plugin SDK and extensions](plugins-and-extensions.md)
- [Anatomy of a tenant installation](../architecture/tenant-instance.md)
- [Environment variables](../reference/environment.md)
- [Models, providers and routing](../subsystems/models.md)

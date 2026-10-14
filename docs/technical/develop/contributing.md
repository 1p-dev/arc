# Conventions and contributing

The repository root carries the short form of this page as `CONTRIBUTING.md`, and `SECURITY.md` beside it holds the trust model and the private reporting route for vulnerabilities. This page carries the conventions a change to the Player One repository has to meet, the order to do the work in, and the short list of rules that exist because breaking one of them took a running installation down.

The repository root `AGENTS.md` is the router. It holds the fundamentals and points at one skill per area under `dev-skills/`, which is where the fuller procedures live: `router-coding` for writing code, `git-discipline` for staging and committing, `repo-hygiene` for anything committed, `router-testing` and `testing-discipline` for tests, `config-safety` for configuration and state paths, and `router-build-deploy` for builds and releases. Each sub-project adds its own file on top: `runtime/AGENTS.md` for the runtime, `ui/AGENTS.md` for the web front end. Read the sub-project file before writing code in it.

`runtime/CONTRIBUTING.md` arrived with the fork and describes the upstream project's process. Its review habits still read across, but its maintainer list, release workflow and code-ownership gates do not apply here. `engram/` and `planning/` hold the project's development memory and design notes: tracked, internal to development, and never linked from documentation.

## Prepare a change

1. **Read the conventions for the surface you are touching.** Start at the root `AGENTS.md`, then the sub-project file, then the dev-skill it routes you to. Search the repository before reading speculatively; it is large and one good search returns the exact files.

2. **Install the git hooks, once per clone.**

   ```sh
   sh scripts/install-git-hooks.sh
   ```

   Git keeps hooks out of version control, so a fresh clone has none. The tracked pre-commit hook scans the lines you are adding for API keys, private key blocks, credentialed URLs and email addresses, and blocks the commit on a hit. Audit the whole tree with `node scripts/secret-scan.mjs --all`. Silence a false positive in `.secret-scan.json` or with an inline `secret-scan-ok` pragma on the line, never by turning the scan off. Note that installing dependencies in `runtime/` re-points `core.hooksPath` at a relative `git-hooks` folder that does not exist at the repository root, which disables both hooks silently: re-run the installer afterwards and confirm `git config --get core.hooksPath` names an absolute path.

3. **Take a branch, and keep the change to one concern.** A fix and an unrelated tidy-up in the same change are harder to review and harder to revert. Maintainers commit to `main` by path in a checkout several of them edit at once, which is why every staging rule below names paths rather than whole-tree commands.

4. **Write the test first, and watch it fail.** Anything that claims to change behaviour gets a test that runs against the unchanged code and fails there. A test that has never failed has proved nothing. Keep the controls that still pass with the change reverted, and say in the test which is which. Pin the wiring, not only the function: drive the real caller, double only the outermost boundary, and let everything between run for real.

5. **Type-check.** This is the cheapest gate and the one nothing else covers, because vitest and esbuild both strip types.

   ```sh
   pnpm --dir runtime tsgo
   npm --prefix ui run typecheck
   ```

6. **Run the test files your change touches, batched into one invocation.**

   ```sh
   cd runtime && pnpm test -- src/one.test.ts src/two.test.ts
   ```

   Use the wrapper rather than raw vitest: it routes the config, the profile and the worker pools. Do not run files one at a time, and do not reach for a whole suite by habit. Match the check to the surface you changed: a change to prose, a Markdown skill or a route catalogue needs the validator that reads those files, not a type-check or a test run.

7. **Add the import-graph guard whenever you add a test file or an import under `runtime/src/`.**

   ```sh
   cd runtime && pnpm test -- src/plugin-sdk/plugin-graph-budget.test.ts
   ```

   It costs a few seconds and it is the only check that catches a transitive import from core or the plugin SDK into `extensions/`. The per-file lint rules and the type-check both pass while one new import drags every channel extension and the embeddings stack into a provider load; that cost 8,618 modules and about three minutes per test fork before it was found in August 2026. When it fails it prints the offending import chain. Raise its ceiling only with a measurement showing the added modules are genuinely needed.

8. **Run the hygiene checks for what you changed.**

   ```sh
   cd runtime && pnpm check
   npm --prefix ui run lint
   ```

   `pnpm check` is one command over the formatter check, the type-check, the linter, the plugin SDK export check and about twenty boundary checks covering extension imports, channel agnosticism, webhook body ordering and pairing scope. Regenerate any baseline your change invalidates, in its own commit: `pnpm config:docs:gen` after a config-schema change, `pnpm plugin-sdk:api:gen` after a change to the public plugin SDK surface. Build only when something genuinely consumes `dist/`.

9. **Format the files you touched, and normalise their line endings.**

   ```sh
   npx oxfmt <path>
   sed -i 's/\r$//' <path>
   ```

   `main` has never been formatter-clean end to end, so a repository-wide `pnpm format` rewrites hundreds of unrelated files and buries your change. Do not introduce a second formatter: the tree uses oxlint and oxfmt, and there is no prettier or editorconfig anywhere in it. A `warning: CRLF will be replaced by LF` at commit time means that file is still CRLF.

10. **Stage and commit by path.**

    ```sh
    git add <paths>
    git commit --only -m "fix(scope): what changed" -- <paths>
    ```

    `git add <paths>` followed by a bare `git commit` still commits the entire index, including anything another session left staged. Put `-m` or `-F` before the pathspec separator, because everything after it is a path. A pathspec commit cannot see an untracked file, so add it first. Before committing a file that was already modified when you started, read its diff and confirm every hunk is yours. Read `git show --stat` afterwards and check the commit is the one you meant.

    The subject shape is `type(scope): what changed`, lower case, no full stop, with the issue number in brackets where there is one. The types in use are `feat`, `fix`, `test`, `docs`, `chore` and `perf`. A subject that changes observable behaviour carries `[BEHAVIOUR]`; a test written to fail against the current code says `RED by design`.

11. **Open the pull request.** Say what changed and why, keep it to one concern, and include a before and an after screenshot for anything visual. If an AI coding tool wrote it, say so and say how far it was tested. Nothing in CI gates a change: `.github/workflows/checks.yml` runs only when somebody starts it from the Actions tab or with `gh workflow run`, and takes a scope input of `typecheck`, `gateway`, `ui`, `unit` or `all`. The other six workflows build and publish images. Four of them fire on a `v*` tag, which makes a tag push a release rather than a checkpoint, and two build on pushes and pull requests touching their own subdirectory.

You are done when `pnpm check` is green from `runtime/`, the test files you touched pass in one run, and `git show --stat` names your commit and only your paths.

## Conventions

| Convention | Rule |
|---|---|
| Line endings | LF everywhere. `.gitattributes` sets `* text=auto eol=lf`. The build, the runtime and the deploy scripts all assume LF, and CRLF breaks shebangs and shows as a whole-file diff. |
| Prose layout | One line per paragraph. Hard-wrapped prose renders as lines cut off midway; write unwrapped and let the editor soft-wrap. |
| Spelling | British English across the repository, with one exception: code, comments and docs inside `runtime/` use American spelling, to match the half-million lines it was forked from. |
| Toolchain | Node 22.19.0 or later (`.nvmrc` pins it, `runtime/package.json` sets the engine). pnpm is pinned by `packageManager` and activated through corepack. The UI uses npm. |
| Formatter and linter | oxfmt and oxlint, per file. `npx oxfmt <path>` to format one file; `pnpm lint` runs oxlint with type-aware rules. |
| Package and import names | The published package is `easy`. Extensions import `player-one/plugin-sdk/<subpath>`. An older import spelling resolves onto the same files for one release. Do not add a third spelling. |
| Environment names | New names are `EASY_*`. A legacy `OPENCLAW_*` twin is one row in `runtime/src/canon/env-names.ts` and is never restated at a read site. |
| Paths | Every path to state, config, workspaces or skills resolves through `runtime/src/canon/paths.ts`, plus the skills store's `resolveProjectsRoot`. Never `os.homedir()`, never a hardcoded state directory. |
| Shared facts | Vocabularies, policy tables and availability rules in the models, providers, accounts and auth domain have one owner under `runtime/src/canon/`. Import it rather than restating it; where importing is impossible, add a parity test beside the canon module that fails when the copy drifts. |
| Tool names | New agent tools take clear, unprefixed names. The historical `oc_` prefix is not the default for new work, and existing tools are not renamed merely to drop it. |
| Layout boundaries | `src/` and `src/plugin-sdk/` never import from `extensions/`. Extension production code imports the plugin SDK subpaths and its own barrels, never core `src/**`, never `src/plugin-sdk-internal/**`, never another extension's sources. |
| File size | `pnpm check:loc` lists every `.ts` or `.tsx` file over 500 lines, and `--max` changes the number. It is a report rather than a gate: it is not part of `pnpm check`, and roughly a tenth of the tree's TypeScript files exceed it today. Treat 500 lines as the point at which a new file should be split. |
| Where a test lives | Runtime tests sit beside their source as `*.test.ts` and are excluded from the Docker build context. UI tests sit beside the component or under `ui/src/test/`. Cross-component tests live in `platform-tests/`, by layer: `platform-tests/` (no runtime, no network) and `evals/` (real model calls, asserting the tool trajectory); the older smoke layer sits under `platform-tests/smoke/` and is excluded from suite-wide runs. |
| Never committed | Secrets and keys of any kind. Personal data: email addresses, host names, IP addresses, chat identifiers, machine-specific paths. Raw control bytes, which make a text file binary to git permanently, with no diffs and no search; construct such bytes in code instead. CRLF or mixed line endings. A version bump or a `v*` tag nobody asked for. `.local/` is gitignored and holds each developer's own machine-specific notes; nothing from it is copied into a tracked file. |

## Guards: what a change must never do

These caused real outages. They are rules, not preferences.

- **Never write something that can throw on the way up.** A runtime that fails at boot is restarted, fails again, and leaves the installation with every surface down and no log beyond the same stack. Nothing throws at module scope, nothing does failable work at import time, every retry and reconnect is bounded, and a fault in one surface degrades that surface rather than the process. Catch at the boundary, mark the consumer degraded, and raise a boot notice naming what is being served instead.
- **Never truncate the configuration file in place.** Configuration is the runtime's lifeline, and an empty or corrupt file crash-loops it. Write only through `writeConfigFileAtomic`, and validate before writing anything the runtime reads at startup.
- **Never assume where anything lives.** Directory roots differ between Kubernetes and bare metal, so a path that works on one proves nothing about the other. Resolve through the canon resolver. A path belonging to another service is not yours to inspect: translate it, or ask that service.
- **Make every step of a store migration idempotent on its own.** A step that throws leaves the schema half moved with the recorded version unchanged, and the next boot runs the same block again from there.
- **Make code that deletes fail closed.** Resolve one exact path and refuse everything else, remove children rather than the container, and write every comparison as a positive test, because a nonsense timestamp sails past a negated guard straight into the delete.
- **Register a new plugin SDK subpath everywhere at once.** A missing entry in the package exports map kills the import with `ERR_PACKAGE_PATH_NOT_EXPORTED`, and the runtime treats that failure as fatal. `node runtime/scripts/add-seam.mjs <name>` writes every registration and `node runtime/scripts/check-plugin-sdk-subpath-exports.mjs` verifies them.
- **Do not build compatibility seams between the runtime, the UI and the shipped content.** They deploy as one unit from one commit, so a mixed-version installation is a broken deploy to fix, not a state to support. No soft-import fallbacks, no version sniffing.
- **Do not remove the ports 8080 and 8081 or the `Sidecar__*` environment names** while older images remain rollback candidates for a running installation.
- **Never bump a version or push a `v*` tag unless you were asked in that same message.** A tag push is a release: it builds and publishes the images that immediately become roll and rollback targets for real installations. Finishing a piece of work is not permission to ship it.
- **Never mutate a running installation without explicit confirmation naming it.** That covers version rolls, resource changes, environment changes, provisions and restarts. Investigation access is read-only.
- **No secrets and no personal data in any tracked file**, including commit messages. A key committed once is compromised for good, and rotation is the only remedy. Use placeholders for hosts, addresses and identifiers.

## Related

- [Setting up a development environment](setup.md)
- [Building and releasing](build.md)
- [Testing](testing.md)
- [Repository layout](../architecture/repository.md)
- [The canon: one owner per fact](../runtime/canon.md)
- [Configuration](../runtime/configuration.md)
- [Plugin SDK and extensions](../runtime/plugins-and-extensions.md)
- [Operating Player One](../operate/README.md)

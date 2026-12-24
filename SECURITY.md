# Security policy

This document describes the trust model Player One is built on, names the boundaries the project treats as load-bearing, says which reports are security reports, and lists what an operator has to do for any of it to hold. It describes design intent. It is not a warranty, a certification or a promise of any outcome: Player One is supplied under the Apache License 2.0, as is, and the person who runs an installation is responsible for it.

## 1. Reporting a vulnerability

Report privately, either through GitHub's private vulnerability reporting on the repository (Security > Report a vulnerability) or by email to hello@1p.dev with "Security" in the subject. Do not open a public issue, pull request or discussion for anything you believe is a vulnerability.

Player One has no bug bounty programme and offers no guaranteed response time. Reports are read and answered in good faith as capacity allows.

A useful report includes:

- A short description and your own severity estimate.
- The affected component, as a file path and line range.
- The commit or release, the deployment shape (Docker Compose, Kubernetes, bare metal), and the operating system. For reports targeting a released version, include evidence from the shipped tag or published image, not only `main`.
- A reproduction against `main` or the latest release.
- Which boundary in section 2 is crossed, and why it is not covered by section 3.2.
- For exposed-secret reports, proof that the credential belongs to Player One or grants access to Player One-operated infrastructure rather than being a third-party or user-controlled secret.

Read sections 2 and 3 first. A report showing the limits of a heuristic this policy does not treat as a boundary is closed as out of scope, and is still welcome as an ordinary issue or pull request (section 3.2). Unvetted scanner output without a reproduction is deprioritised.

## 2. Trust model

Player One is a single-operator installation. One person, or one small group who trust each other, owns an installation, its agents, its memory and its connected accounts. Player One does not model mutually distrustful operators sharing one installation, and it does not treat the language model as a trusted party. Everything below follows from those two statements.

### 2.1 Definitions

- **Installation.** One runtime, its state directory, its web UI, and the services beside it (Fold and Qdrant, the vault broker, the search indexer, the voice bot, the document toolchain). A complete installation runs all of them.
- **Operator.** A person holding a paired device or a login for the web UI. Authenticated operator connections are trusted, subject to method scopes (section 2.3).
- **Trusted agent.** An ordinary agent: the main assistant, the coordinator, the general worker, any forged internal specialist. It runs with the tool policy the operator gave it.
- **Sandboxed agent.** A customer-facing agent under Linux-level isolation with a fixed tool floor, reachable by members of the public through a channel binding.
- **Input surface.** Any way content enters a model's context: operator messages, channel messages, email, web pages, files in a workspace, tool results, MCP server responses, memory recalled from Fold, skill and knowledge files.
- **Trust envelope.** Whatever the runtime's own user can reach on the host, plus every account the operator connected. Running Player One grants it that much.

### 2.2 The model is not trusted

Assume any content on any input surface can steer a model, and that a model can therefore be steered into emitting any tool call its policy allows. Prompt injection is treated as a given, not as a bug. The design question is what an agent can reach once it has been steered, and the answer is set by the boundaries below, not by the model's judgement.

### 2.3 Boundaries

These are the mechanisms Player One relies on. A report that crosses one of them is in scope.

**The operating system.** The runtime's own user holds its home directory and vault key directory at mode 700, and the vault database, key ring and service-credential files at mode 600 (and `1p security audit --fix` sets the state directory to mode 700).

Player One is a single-user platform, and since the operator ruling of 7 September 2026 (release 0.3.206) it says so in code as well as in this document. Every unsandboxed command runs as the runtime's own user: the exec tool, the CLI backends, MCP servers started over standard input and output, the coding harnesses, the flow runtime and the document toolchain alike. The per-agent Linux principals and the loopback SSH transport that once carried them are deleted, and so is the separate identity the vault launcher used to run under. Nothing separates one trusted agent from another at the operating-system level, and nothing is meant to: what bounds a trusted agent is its tool policy and its approvals, and what bounds the installation is the account the runtime itself runs as.

A sandboxed agent is the exception, and keeps its jail: a separate unprivileged Linux user (uid 20000 to 20999) with a mode 700 home and workspace, reached over loopback SSH with forwarding and password login disabled, provisioned by the one binary the runtime holds a sudoers line for. Jailed agents sharing a host are separated by uid and mode bits, not by namespaces; a wrong mode is a real hole, and `sudo sandbox-agent check` exists to catch drift.

So the question to settle before an agent reads untrusted content is which kind of agent it is. A jailed agent is bounded by the jail. A trusted one is bounded by its tool policy, by command approvals, and by an exec sandbox if the installation has configured one, which puts its shell in a Docker container built from the sandbox images instead of on the runtime host.

**The sandboxed-agent floor.** A jailed agent reaches exactly the persisted allowlist, checked fail-closed at the invoke endpoint, capped by a fixed thirteen-name ceiling that a hand-edited configuration cannot widen. It has no shell, no vault, no general search, no web access, no memory writes, no team or job membership, and cannot edit itself. Everything else it can do is a dynamic tool the owner wrote, carrying the `sandbox_` prefix, whose secrets are resolved server-side. File reads go through a bridge that rejects absolute paths, `..` and symlink escapes.

**The vault.** Values are encrypted at rest under a per-record data key wrapped by a key provider, and stored credentials never enter a model's context, a transcript or a log (only non-captured `secure-note` items can enter model context under an explicit `read` grant). An agent holds metadata and an opaque reference. Use requires a grant, evaluated with deny winning; sandboxed and passthrough agents are refused before any grant is read. A native launcher injects a value into one child process, which runs as the runtime's own user: the broker registers that session against the runtime's uid and serves the data socket only to a peer holding exactly that uid, so the capability in the child's environment is usable by the runtime's own children and by nothing else on the machine. Binding validation and broker registration both happen before the spawn, so an unauthorised reference fails without running anything. Management is hard-excluded from every agent. Material enters through a masked browser form posted straight to the vault, server-side generation, or a loopback-only capture from a command; nothing model-authored supplies it.

**Authentication and scopes.** A browser or paired device proves possession of an Ed25519 key against a nonce, receives a per-role device token, and can be removed and revoked on Admin > Devices (`device.pair.remove`), closing its live WebSocket immediately and adding its device id to a permanent denylist. The shared installation credential is never handed to a browser. External applications present a scoped API key, stored as a digest, refused on the LLM endpoint if they present the installation credential instead. Every runtime method carries a scope (`operator.read`, `operator.write`, `operator.admin`, `operator.approvals`, `operator.pairing`). Browser-origin WebSocket sign-ins and webhook requests are rate-limited by default; rate limiting for API keys, other HTTP routes and non-browser WebSocket connects is off unless `gateway.auth.rateLimit` is configured.

**Channel gates.** A message from a channel passes a direct-message policy (`pairing` stops an unknown sender and issues a code; `open` and `disabled` are the alternatives) and two independent group gates before it reaches an agent. Each sender gets a session of their own, so one sender's context does not bleed into another's.

**Tool policy.** Hard exclusions no policy can grant, an allowlist reader that fails closed on an unreadable configuration, owner-only names stripped for non-owner senders, and a second fail-closed reachability check at the invoke endpoint for jailed agents.

**Temp folder boundary.** Local media handoff and sandbox-adjacent temp files use a dedicated Player One temp root (`/tmp/player-one`, falling back to `os.tmpdir()/player-one` or `player-one-<uid>` on multi-user hosts; `runtime/src/infra/tmp-player-one-dir.ts`). Sandbox media validation accepts absolute temp paths only under that managed root, not arbitrary host temp directories.

**The login handoff.** When a person signs in to a site for an agent, keystrokes travel over VNC into a remote Chromium on loopback, the agent's action set is cut to inspection for the duration, and the only public route is the installation's own HTTPS origin with a per-handoff password in the URL fragment. The password never enters the transcript.

### 2.4 Heuristics, and what they are not

The following are useful and are not boundaries. Defeating one is not a vulnerability under this policy.

- **Command approvals.** A trusted agent's risky command waits for an operator decision, and a run with nobody to ask is refused by name rather than held for a card that would expire unanswered. A shell is Turing-complete; approvals bind the exact request and cannot model everything an interpreter may load.
- **Process inspection.** Under the Conservative and Most things permission modes, the runtime checks shell commands for process-inspection commands and requires an operator-granted Vault capability before running them (not applied under the Everything permission mode or full elevated execution). Like command approvals, this is a command-text check on an unsandboxed shell rather than an operating-system boundary; OS-level process isolation requires an exec sandbox or a sandboxed agent.
- **Output redaction.** The vault launcher removes exact secret byte sequences from a child's output and makes no claim about transformed or encoded forms.
- **Skill scanning.** A synthesised skill pack is scanned fail-closed before an agent is forged from it. The scanner is a review aid; the boundary for third-party skills is operator review before install.
- **The secret scan in the git hooks**, which guards the repository, not a running installation.
- **Data-handling policies in skills**, which shape what an agent chooses to do with personal data and are only as strong as the model following them.

### 2.5 Operators, skills, plugins and MCP servers

Authenticated operators are trusted for that installation. Session identifiers are routing handles, not authorisation boundaries. If one operator can read another's conversations on the same installation, that is the model working as designed; people who must not see each other's data need separate installations.

A skill, a plugin, an extension or an MCP server the operator installs runs inside the trust envelope. A shipped skill is a Markdown file the model reads; a plugin or extension is code running as the runtime's user; an MCP server is a process the runtime spawns and whose responses are an input surface. Installing one is an act of trust equal to running that code yourself, and reviewing it means reading its code and scripts, not its description. A malicious or buggy third-party skill, plugin or MCP server is not a vulnerability in Player One. A bug in the install or discovery path that hides from the operator what they are installing is (section 3.1).

### 2.6 External surfaces

Every way a caller outside the installation can dispatch work, resolve an approval or receive output:

- The web UI over WebSocket, behind device pairing and the installation credential.
- Messaging channels (Telegram, WhatsApp, Slack, Discord, email and others), behind the channel gates.
- Inbound webhooks, configured on Admin > Webhooks.
- The LLM proxy endpoints under `/proxy/openai/v1`, `/proxy/anthropic`, `/proxy/anthropic-any` and `/proxy/usage`, behind scoped API keys. The runtime's direct HTTP compatibility endpoints (`POST /v1/chat/completions`, `POST /v1/responses`, `GET /v1/models`) authenticate trusted operators with the shared runtime bearer secret or local runtime capabilities, and where configured also admit scoped `phone-line` keys (on `/v1/chat/completions`) and session-isolated non-owner software platform-caller tokens.
- Hosted pages under `/__files__/<id>`: the 128-bit identifier in the address is the only guard on a GET, and a leaked link opens the page until the mount ends. Posting back needs a second secret and a same-origin request.
- The browser login route under `/v1/browser-login`, capability URLs valid for one handoff.
- The internal API between services, authenticated with `PLAYER_ONE_INTERNAL_SECRET`, and the service secrets beside it (`PLAYER_ONE_GATEWAY_TOKEN`, `SEARCH_INDEXER_API_KEY`, `FOLD_TOKEN`).
- The ACP command, which bridges a local process to a session over stdio.

Uniform rules: every surface that crosses the network needs its credential; a code path that dispatches work, resolves an approval or relays output with no credential configured is a bug in scope; and within the trusted-operator set every caller is equally trusted (while scoped API keys, paired nodes and software platform callers remain bounded by their own scopes and isolation rules).

## 3. Scope

### 3.1 In scope

- Escape from a boundary in section 2.3: a sandboxed agent reaching the host, another uid, the vault, a shell or a tool outside its floor; a trusted agent's exec sandbox, where configured, reaching what it claimed to confine.
- Vault material reaching a model context, a transcript, a log, a backup that did not ask for it, or a process the grant did not name.
- Unauthenticated or wrongly scoped access on any surface in section 2.6: dispatching work, reading history, resolving an approval or pairing a device without the credential or scope that surface requires.
- A channel gate that admits a sender it should have stopped, or a session key that mixes senders.
- Code behaving contrary to this document or to the technical documentation under `docs/technical/`, where the documented stance is the security-relevant one.
- Supply-chain and install-path bugs that prevent an operator from seeing what a skill, plugin or pack will do.

### 3.2 Out of scope

Out of scope means not a vulnerability under this policy. Most of these are still worth an ordinary issue or pull request; they just do not go through the private channel and get no advisory.

- Prompt injection on its own. Making a model emit unusual output, by any means, is not a report until it crosses a boundary in section 2.3.
- Bypasses of the heuristics in section 2.4, or heuristic/parity differences in command-risk detection across exec surfaces (`gateway`, `node`, `sandbox`) without a boundary bypass.
- What a chosen posture permits: a trusted agent's shell reaching host state when no exec sandbox is configured (`agents.defaults.sandbox.mode` defaults to `off`), a tool doing what its policy allows, explicit trusted-operator control surfaces (such as browser evaluate, canvas eval, or `node.invoke`) or authorized local actions without a boundary bypass, and operator-enabled `dangerous*`/`dangerously*` options that weaken defaults.
- Anything that requires write access to the state directory, the configuration, the key ring or a workspace, which is already inside the trust envelope, including claims that rely on pre-existing local symlink/hardlink priming, post-approval executable swaps on a trusted host, or operator-configured regex patterns (ReDoS) without a separate untrusted boundary bypass.
- One operator reading another's data on a shared installation.
- One trusted agent reaching another trusted agent's files or processes on the host. Player One is a single-user platform and trusted agents share the runtime's own user by design (section 2.3); an agent that must be confined belongs in the sandbox.
- Third-party skills, plugins, extensions and MCP servers behaving badly once installed.
- Public exposure of the runtime, the services or their ports without HTTPS, authentication and a firewall in front, or missing HSTS on loopback/local deployments.
- Exposed third-party or user-controlled credentials that are not Player One-owned and do not grant access to Player One-operated infrastructure.
- Third-party credentials the operator connected being misused by a service the operator connected them to.
- A hosted page's link being shared onward by someone who held it.

## 4. Deployment hardening

Matching isolation to the trust of the content an agent will read is the one decision that matters most. Beyond that:

- Put HTTPS in front. The Compose stack ships Traefik as the front door; behind your own proxy, terminate TLS there and set `PLAYER_ONE_PUBLIC_URL` to the public origin. Leave `PLAYER_ONE_GATEWAY_URL` empty so the browser is sent to `wss://<host>/ws`; if you set it, include the `/ws` path.
- Generate every secret in `.env` with `openssl rand -hex 32`, keep the file out of version control, and never reuse a secret between services.
- Do not expose the runtime port, Fold, Qdrant, the indexer or the voice bot to the internet directly. Only the front door should be reachable, and even that belongs behind a VPN or an allowlist where the installation is personal.
- If you use an external sign-in provider, limit its client to the people you want. Everyone it lets through becomes an operator of the installation, whatever role it gives them.
- Leave direct-message policy on `pairing` for every channel a stranger could message, and keep group allowlists tight. `open` is for a bot you intend the public to reach, bound to a sandboxed agent.
- Put every customer-facing agent in the sandbox. Give it knowledge files and narrow `sandbox_` tools, never credentials.
- Decide where a trusted agent's shell runs, and configure an exec sandbox if that agent reads untrusted content or if the runtime host carries anything you would mind losing.
- Keep the vault key ring where the documentation says and back it up separately from the database. A lost key ring leaves the vault locked with no recovery.
- Treat a backup exported with the Secrets option together with its passphrase as sensitive credential material: every archive part is encrypted with `age` under the passphrase you choose, and anyone with both the archive and the passphrase can recover your stored secrets.
- Do not sign the managed browser in to personal accounts on an installation other people use. A browser profile is a durable identity.
- Review a skill, plugin or MCP server before installing it, by reading it. Prefer strong model tiers for tool-enabled agents that read untrusted input, because weaker tiers are easier to steer.
- Revoke devices you no longer recognise on Admin > Devices, rotate API keys you no longer need on Admin > API keys, and read the vault's Activity tab occasionally.
- Run `1p security audit --deep` (and `--fix`) to check an installation's configuration and host hardening.
- Keep `tools.exec.applyPatch.workspaceOnly: true` (and `tools.fs.workspaceOnly: true` where strict workspace confinement is wanted), keep `agents.list[].subagents.allowAgents` narrow, and pass `sandbox: "require"` on `sessions_spawn` when delegated runs must stay sandboxed.
- Keep `hooks.gmail.allowUnsafeExternalContent` and `hooks.mappings[].allowUnsafeExternalContent` disabled outside tightly scoped debugging.
- Keep Node.js current (minimum `22.19.0`, matching `runtime/package.json` `engines.node`) and keep the gateway runtime process running as the non-root `node` user (in the official container image, `deploy/start.sh` starts as root to supervise `sshd` and the `player-one-vault` broker and drops the Node runtime to `node`).
- Keep the installation current. Fixes are released through the images and tags described in the technical documentation, and an installation that stops updating stops receiving them.

None of these steps is done for you, and none is verified by Player One at runtime. They are the operator's responsibility.

## 5. Disclosure

- Coordinated disclosure: 90 days from the report, or until a fix is released, whichever comes first, extended by agreement where a fix needs longer.
- Channel: the private advisory thread on GitHub, or the email correspondence.
- Credit: reporters are credited in release notes unless they ask not to be.

## 6. Where the detail lives

- [Sandboxed agents](docs/technical/subsystems/sandbox.md)
- [Vault](docs/technical/subsystems/vault.md)
- [Auth, devices and API keys](docs/technical/runtime/auth.md)
- [Tools and tool policy](docs/technical/runtime/tools.md)
- [Channels and communication](docs/technical/subsystems/channels.md)
- [Managed browser](docs/technical/subsystems/browser.md)
- [Hosting and interactive pages](docs/technical/subsystems/hosting.md)
- [The LLM endpoint](docs/technical/reference/llm-endpoint.md)
- [Self-hosting](docs/technical/operate/self-hosting.md)

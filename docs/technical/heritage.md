# Heritage

Easy started as its own project. Early on we brought in OpenClaw, the open-source agent harness by Peter Steinberger, as the foundation of our gateway and runtime, and forked from there.

We then built Easy around the work our own business does every day: teams of agents, coordinated jobs, business processes written in plain English, a memory layer, sandboxed customer-facing agents, and a web interface the whole team can use. Months of production use with customers shaped each of those decisions.

The fork has since diverged substantially. Easy is not an OpenClaw distribution and is not compatible with it: skills, plugins, configuration and stored state do not transfer, and we do not track upstream releases. For anyone moving across, a one-way migration tool, `easy migrate`, is planned: it will import what it can and report what it cannot. It does not exist yet.

Underneath both sits Pi, the open-source coding agent by Mario Zechner ([github.com/earendil-works/pi](https://github.com/earendil-works/pi)). Every agent turn in Easy executes on the embedded Pi runner, pinned to a fixed version and carried with source patches of our own. It is a reduced and modified Pi: the agent loop and its tools, with Easy's own model routing, failover, retry, compaction, tool policy and session storage in place of Pi's, and the parts that duplicated them patched out. It is an integral part of the system rather than a dependency in the background.

OpenClaw is MIT licensed, and its copyright and licence notices travel with the parts of Easy derived from it. Pi is MIT licensed too, and is credited in `NOTICE`.

Easy is released under the MIT licence. Portions derived from OpenClaw remain under the original OpenClaw MIT licence and copyright; see `LICENSE` and `NOTICE`.

## Timeline

- **22 February 2026.** The repository's first commit adds OpenClaw as a git submodule beside the web UI. It was tracked that way for three weeks, last pinned at upstream `v2026.3.2`.
- **12 March 2026.** The submodule is removed. For the next three months the runtime runs as installed upstream releases with source patches applied at deploy time.
- **24 March 2026.** The source fork is cut from upstream tag `v2026.3.23` in a separate repository, and every patch becomes a commit on it. The fork carries 215 commits after that tag: 54 upstream correction picks and 161 changes of our own.
- **11 June 2026.** The fork is vendored into this repository as one import, with no per-commit history, and stops tracking upstream. The archived fork repository keeps the history older than the import.
- **September 2026.** The directory is renamed `runtime/` and the product name in prose is Easy.

Because OpenClaw arrived as a submodule and later as a single import, none of its commits are in this repository's history. Attribution is documentary: this page, `LICENSE`, `NOTICE` and `runtime/LICENSE`, which carries the upstream copyright and permission notice as required by the MIT licence.

## Related

- [Licensing](licensing.md), what each part of the repository declares.
- [Runtime overview](runtime/README.md), what the runtime is today.

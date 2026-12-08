# Heritage

Player One is its own project. We built it around the work our own business does every day: teams of agents, coordinated jobs, business processes written in plain English, a memory layer, sandboxed customer-facing agents, and a web interface the whole team can use. Months of production use with customers shaped each of those decisions.

Player One tracks no upstream project. Changes are made directly in this repository, and skills, plugins, configuration and stored state written for other agent platforms do not transfer.

Underneath it sits Pi, the open-source coding agent by Mario Zechner ([github.com/earendil-works/pi](https://github.com/earendil-works/pi)). Every agent turn in Player One executes on the embedded Pi runner, pinned to a fixed version and carried with source patches of our own. It is a reduced and modified Pi: the agent loop and its tools, with Player One's own model routing, failover, retry, compaction, tool policy and session storage in place of Pi's, and the parts that duplicated them patched out. It is an integral part of the system rather than a dependency in the background.

Player One is released under the Apache License 2.0. Pi is MIT licensed, and is credited in `NOTICE`. Code derived from other open-source projects keeps its original licence and copyright notices, which travel with it: see `LICENSE`, `NOTICE` and `runtime/LICENSE`, which carries the copyright and permission notice the MIT licence requires.

## Related

- [Licensing](licensing.md), what each part of the repository declares.
- [Runtime overview](runtime/README.md), what the runtime is today.

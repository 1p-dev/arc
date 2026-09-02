# Heritage

Easy started as its own project. Early on we brought in OpenClaw, the open-source agent harness by Peter Steinberger, as the foundation of our gateway and runtime, and forked from there.

We then built Easy around the work our own business does every day: teams of agents, coordinated jobs, business processes written in plain English, a memory layer, sandboxed customer-facing agents, and a web interface the whole team can use. Months of production use with customers shaped each of those decisions.

The fork has since diverged substantially. Easy is not an OpenClaw distribution and is not compatible with it: skills, plugins, configuration and stored state do not transfer, and we do not track upstream releases. For anyone moving across, we provide a one-way migration tool that imports what it can and reports what it cannot.

OpenClaw is MIT licensed, and its copyright and licence notices travel with the parts of Easy derived from it.

Easy is released under the MIT licence. Portions derived from OpenClaw remain under the original OpenClaw MIT licence and copyright; see `LICENSE` and `NOTICE`.

## Related

- [Licensing](licensing.md), what each part of the repository declares.
- [Runtime overview](runtime/README.md), what the runtime is today.

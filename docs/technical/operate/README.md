# Operating Player One

How to run an installation of Player One yourself and keep it healthy. The pages here are for whoever operates the machine: connecting the AI providers the runtime needs, deploying the search stack, reading the health endpoints and knowing what to do when a check fails. For what a customer sees and does inside an installation, start with [Your installation](https://docs.1p.dev/parts/your-installation/).

Most day-to-day operation happens by asking the main assistant: it repairs a stale model list, cleans a full disk, reconnects a channel and reports what it found. These pages cover the layer underneath, where a person with shell access is needed.

## Pages

- [Self-hosting](self-hosting.md): a complete installation with Docker Compose, the environment file, the first start and the voice bot.
- [Providers](providers.md): what an installation needs from each AI provider, and how a key or a sign-in reaches the runtime.
- [Search deployment](search.md): Fold, its vector store and the indexer, and how they attach to a runtime.
- [Health and troubleshooting](health.md): the readiness and health endpoints, what each state means, and the repair paths.
- [UI assets from a CDN](ui-asset-origin.md): serving the web UI's `/assets/` files from a shared host, the check that guards it and the headers the CDN must send.

## Related

- [Architecture overview](../architecture/README.md), for what the components are.
- [Anatomy of a tenant installation](../architecture/tenant-instance.md), for what lives on disk.
- [Configuration](../runtime/configuration.md), for `1p.json` and the environment.
- [Environment variables](../reference/environment.md) and [Health endpoints](../reference/health.md), the reference pages.

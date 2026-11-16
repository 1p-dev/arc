# Technical documentation

How Player One is built: the components, the runtime, the flow language, the memory stack, the services, reference material, and how to develop, operate and self-host it. For what Player One does and how to use it, start at the [customer documentation](https://docs.1p.dev/).

This documentation is being written. Pages marked as not yet written are listed so the shape is visible.


## Architecture

- [Architecture overview](architecture/README.md)
- [Repository layout](architecture/repository.md)
- [Anatomy of a tenant installation](architecture/tenant-instance.md)

## Runtime

- [Runtime overview](runtime/README.md)
- [Protocol and connection](runtime/protocol.md)
- [Auth, devices and API keys](runtime/auth.md)
- [Sessions and chat history](runtime/sessions.md)
- [Prompt assembly and instruction scopes](runtime/prompt-assembly.md)
- [Tools and tool policy](runtime/tools.md)
- [Skills mechanism](runtime/skills.md)
- [Configuration](runtime/configuration.md)
- [Plugin SDK and extensions](runtime/plugins-and-extensions.md)
- [The canon: one owner per fact](runtime/canon.md)

## Subsystems

- [Agents and Forge](subsystems/agents.md)
- [Projects](subsystems/projects.md)
- [Teams](subsystems/teams.md)
- [Workspaces and cloud sync](subsystems/workspaces.md)
- [Jobs and orchestration](subsystems/jobs.md)
- [Arc](subsystems/arc.md)
- [Scheduling and webhooks](subsystems/scheduling.md)
- [Voice](subsystems/voice.md)
- [Channels and communication](subsystems/channels.md)
- [Vault](subsystems/vault.md)
- [Sandboxed agents](subsystems/sandbox.md)
- [Models, providers and routing](subsystems/models.md)
- [Hosting and interactive pages](subsystems/hosting.md)
- [Site Assist](subsystems/site-assist.md)
- [Backup and restore](subsystems/backup-restore.md)
- [Update gate and release notes](subsystems/update-gate.md)
- [Resource awareness](subsystems/resources.md)
- [Coding harness](subsystems/coding-harness.md)
- [Locks](subsystems/locks.md)
- [Machines](subsystems/machines.md)
- [Player One MCP server](subsystems/player-one-mcp.md)
- [Signed requests](subsystems/signed-requests.md)
- [Managed browser](subsystems/browser.md)
- [UI cards](subsystems/ui-cards.md)

## Flowdown

- [Flowdown overview](flowdown/README.md)
- [Language reference](flowdown/language.md)
- [Linter and compiler](flowdown/compiler.md)
- [Triggers and providers](flowdown/triggers.md)
- [Flow tools and runtime methods](flowdown/tools.md)

## Memory

- [Memory overview](memory/README.md)
- [Fold, full-text search and context search](memory/search.md)

## UI, services and companions

- [Fold](memory/fold.md)
- [Engram](memory/engram.md)
- [Web UI architecture](ui/README.md)
- [Services](services/README.md)
- [Sidekick](subsystems/sidekick.md)

## Reference (Phase 3)

- [Runtime RPC methods](reference/rpc-methods.md)
- [Tools and toolsets](reference/tools.md)
- [Configuration keys](reference/configuration.md)
- [Environment variables](reference/environment.md)
- [Health endpoints](reference/health.md)
- [UI routes](reference/ui-routes.md)
- [Flowdown lint rules](reference/flowdown-lint-rules.md)
- [The LLM endpoint](reference/llm-endpoint.md)

## Developing and operating

- [Setting up a development environment](develop/setup.md)
- [Building and releasing](develop/build.md)
- [Testing](develop/testing.md)
- [The scriptable provider](develop/scriptable-provider.md)
- [Conventions and contributing](develop/contributing.md)
- [Plugin migration status](develop/plugin-migration.md)
- [Operating Player One](operate/README.md)
- [Self-hosting](operate/self-hosting.md)
- [Providers](operate/providers.md)
- [Search deployment](operate/search.md)
- [Health and troubleshooting](operate/health.md)
- [Heritage](heritage.md)
- [Licensing](licensing.md)

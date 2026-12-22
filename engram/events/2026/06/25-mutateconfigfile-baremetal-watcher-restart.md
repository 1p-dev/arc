# Removing an env.vars key is hot on k8s but restarts on bare-metal

`mutateConfigFile` (`plugin/src/config-write.ts`) is the sanctioned, cross-process-locked
writer for `openclaw.json`. Its doc says `writeConfigFile` refreshes the in-process
snapshot "without a restart -- the config-file watcher does not fire on k8s volumes".

Caveat learned live on dev-host: **on a normal (bare-metal) filesystem the config-file watcher
DOES fire.** So a `mutateConfigFile` write that deletes `env.vars.<KEY>` is picked up by
the watcher, which builds a reload plan; `env.*` has no rule in `config-reload-plan.ts`,
so it defaults to `restartGateway` and the gateway SIGUSR1-restarts.

Net behaviour of the env -> store MIGRATE (see the provider-env-vs-store note):
- **k8s** (PVC volume): watcher silent -> env removal is hot (snapshot refresh only).
- **bare-metal** (dev-host/staging-host): watcher fires -> one restart on the env-removal half.

This is benign: the credential is already in auth-profiles (which wins dispatch), so the
provider keeps serving across the restart, and future add/remove via the store path is
hot. A blanket `env` hot rule in `BASE_RELOAD_RULES` was rejected: env.vars only reaches
`process.env` at boot, so making all env changes hot would silently stop a newly-added
env provider key from ever applying.

Related: an internal note.

---
created: 2026-04-22
updated: 2026-04-24
---
# Plugin Deploy Bundle Loading

On dev-host, Player One loads the team-orchestration plugin from the extension root as `index.ts` or `index.js`. Deploying only `plugin/dist/index.js` is not enough; the built bundle must also be copied to the extension root names that the loader actually reads.

## Dev-host Pattern

After building the plugin, sync the built JavaScript content to:

- `dist/index.js`
- root `index.js`
- root `index.ts`

The root `.ts` file can contain built JavaScript because plain JavaScript is valid TypeScript for the loader. Do not deploy raw source TypeScript with unresolved local imports.

Restart the gateway after syncing. The process does not hot-reload the new bundle; an old process can make a correct deploy look broken.

## Related Gotchas

- Plugin-registered RPC methods default to `operator.write` scope. Device-paired UI/test clients have this, but a CLI shared token may be read-only.
- Other agents can hot-patch `dist/index.js` on a server. Always mirror fixes into the repo before finishing, otherwise the next clean deploy will wipe them.
- Do not record API keys in memory. If a provider key exists on dev-host, record only the provider and config shape, never the value or prefix.

## History

- 2026-04-22: Root `index.ts` loading and provider test RPC notes captured.
- 2026-04-24: Gateway restart and root bundle sync gotchas reinforced during Flowdown debugging.

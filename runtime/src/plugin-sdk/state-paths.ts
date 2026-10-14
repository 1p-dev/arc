// Public state/config path helpers for plugins that persist small caches.

export { resolveOAuthDir, resolveStateDir, STATE_DIR } from "../config/paths.js";
// The config-file NAMING fact, for the one caller that has to choose a config
// name before any runtime exists: the container pre-flight
// (ops/deploy/docker-setup.mjs) seeds a config before start.sh launches the
// runtime, so the name it picks is the name a tenant is born with. It asks the
// canon through this seam rather than carrying a second copy of the rule
// (AGENTS.md, one owner per fact); the image resolves the seam to the built
// dist through `/app/team-orchestration/node_modules/player-one`.
export { PLAYER_ONE_CONFIG_FILENAME, resolveConfigFilenameIn } from "../canon/config-path.js";
export { resolveCredentialLayout, type CredentialLayout } from "../config/credential-paths.js";

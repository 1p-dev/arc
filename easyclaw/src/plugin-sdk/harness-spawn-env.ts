// Public plugin-SDK surface: resolve per-harness spawn env (e.g. GEMINI_API_KEY +
// GEMINI_CLI_TRUST_WORKSPACE for the gemini harness), re-applied after the acpx
// provider-auth strip. The acpx runtime calls this so a harness gets its OWN provider
// credential without leaking other providers' keys into it.
export { resolveHarnessSpawnEnv } from "../agents/harness-spawn-env.js";

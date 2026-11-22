// GitHub Copilot's API facts for the github-copilot provider plugin: the account's API host, read before a dispatch.
// Core owns them (agents/providers/github-copilot-*.ts) because the connect check and Arc's endpoint use them too; the
// request facts every Copilot request carries are applied at the API registry's seam (providers/provider-dispatch.ts).

export { COPILOT_DEFAULT_API_BASE_URL } from "../agents/providers/github-copilot-api.js";
export { CopilotTokenRefusedError, resolveCopilotApiBase } from "../agents/providers/github-copilot-host.js";

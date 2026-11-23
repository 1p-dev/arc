// GitHub Copilot's API facts for the github-copilot provider plugin: the account's API host, read before a dispatch,
// and the models the connected accounts are served (stored on each credential from GitHub's model list).
// Core owns them (agents/providers/github-copilot-*.ts) because the connect check and Arc's endpoint use them too; the
// request facts every Copilot request carries are applied at the API registry's seam (providers/provider-dispatch.ts).

export {
  COPILOT_ACCOUNT_URL,
  COPILOT_DEFAULT_API_BASE_URL,
  copilotAccountReadHeaders,
} from "../agents/providers/github-copilot-api.js";
export { CopilotTokenRefusedError, resolveCopilotApiBase } from "../agents/providers/github-copilot-host.js";
export { copilotModelServed, copilotServedModels } from "../agents/providers/github-copilot-models.js";

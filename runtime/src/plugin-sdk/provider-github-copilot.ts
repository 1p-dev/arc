// GitHub Copilot's API facts for the github-copilot provider plugin: the account's API host, read before a dispatch,
// and the models the connected accounts are served (stored on each credential from GitHub's model list).
// Core owns them (agents/providers/github-copilot-*.ts) because the connect check and Arc's endpoint use them too; the
// request facts every Copilot request carries are applied at the API registry's seam (providers/provider-dispatch.ts).

export {
  COPILOT_ACCOUNT_URL,
  COPILOT_DEFAULT_API_BASE_URL,
  COPILOT_MODELS_METADATA_KEY,
  COPILOT_OAUTH_CLIENT_ID,
  GITHUB_COPILOT_PROVIDER_ID,
  copilotAccountReadHeaders,
  errorClassOf,
  isHeaderSafeToken,
} from "../agents/providers/github-copilot-api.js";
export { validateGitHubCopilotCredential } from "../agents/providers/github-copilot-credential-validation.js";
export { CopilotTokenRefusedError, resolveCopilotApiBase } from "../agents/providers/github-copilot-host.js";
export { copilotModelServed, copilotServedModels } from "../agents/providers/github-copilot-models.js";
export { ProviderCredentialValidationError } from "../agents/providers/provider-credential-validation.js";

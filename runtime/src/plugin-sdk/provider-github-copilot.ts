// GitHub Copilot's API facts for the github-copilot provider plugin: the account read, its API host and the headers
// its requests carry. Core owns them (agents/providers/github-copilot-api.ts) because the connect check proves a token
// with them too.

export {
  COPILOT_DEFAULT_API_BASE_URL,
  COPILOT_REQUEST_HEADERS,
  type CopilotAccount,
  readCopilotAccount,
} from "../agents/providers/github-copilot-api.js";

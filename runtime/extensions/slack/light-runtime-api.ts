// The Slack helpers core needs on the gateway's eager path, without the Slack web client.
// `api.ts` re-exports `./src/client.js` and the actions and sender built on it, which load
// `@slack/web-api` (with axios, about 90 modules); core imports these from here instead
// (`gateway/server-http.ts`, `infra/outbound/outbound-session.ts`) and loads `api.ts` only
// when it needs a client. `gateway/gateway-eager-graph.test.ts` keeps the client out.
export { resolveSlackAccount } from "./src/accounts.js";
export { handleSlackHttpRequest } from "./src/http/registry.js";
export { normalizeAllowListLower } from "./src/monitor/allow-list.js";
export { parseSlackTarget } from "./src/targets.js";

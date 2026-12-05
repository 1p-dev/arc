import { definePluginEntry } from "player-one/plugin-sdk/plugin-entry";
import { fetchXaiUsage } from "./usage.js";
import { fetchXaiAccountIdentity } from "./xai-account-identity.js";
import { refreshXaiOAuthCredential } from "./xai-oauth.js";
import { xaiWebOAuth } from "./xai-web-oauth.js";

const PLUGIN_ID = "xai-subscription";
const PROVIDER_ID = "xai";

export default definePluginEntry({
  id: PLUGIN_ID,
  name: "xAI SuperGrok Subscription",
  description: "Portable SuperGrok / X Premium subscription attachment for xAI",
  register(api) {
    api.registerProviderAttachment({
      providerId: PROVIDER_ID,
      webOAuth: xaiWebOAuth,
      fetchAccountIdentity: fetchXaiAccountIdentity,
      refreshOAuth: refreshXaiOAuthCredential,
      usage: { authMode: "oauth-accounts", signInOnlyMeter: true },
      resolveUsageAuth: async (ctx) => await ctx.resolveOAuthToken(),
      fetchUsageSnapshot: async (ctx) => await fetchXaiUsage(ctx.token, ctx.timeoutMs, ctx.fetchFn),
    });
  },
});

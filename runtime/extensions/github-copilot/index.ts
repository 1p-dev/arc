import {
  ensureAuthProfileStore,
  listProfilesForProvider,
  resolveUsableAuthProfileOrder,
} from "player-one/plugin-sdk/agent-runtime";
import { definePluginEntry, type ProviderAuthContext } from "player-one/plugin-sdk/plugin-entry";
import { coerceSecretRef, createProviderApiKeyAuthMethod } from "player-one/plugin-sdk/provider-auth";
import { githubCopilotLoginCommand } from "player-one/plugin-sdk/provider-auth-login";
import {
  COPILOT_DEFAULT_API_BASE_URL,
  copilotModelServed,
  copilotServedModels,
  resolveCopilotApiBase,
} from "player-one/plugin-sdk/provider-github-copilot";
import { curatedDefaultModelRef, curatedModelDefinitionsForProvider } from "player-one/plugin-sdk/provider-models";
import { copilotDeviceSignIn } from "./device-sign-in.js";
import { PROVIDER_ID } from "./models.js";
import { refreshGitHubCopilotOAuthCredential } from "./oauth-refresh.js";
import { fetchCopilotUsage } from "./usage.js";

const COPILOT_ENV_VARS = ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"];

function resolveFirstGithubToken(params: { agentDir?: string; env: NodeJS.ProcessEnv }): {
  githubToken: string;
  hasProfile: boolean;
} {
  const authStore = ensureAuthProfileStore(params.agentDir, {
    allowKeychainPrompt: false,
  });
  const hasProfile = listProfilesForProvider(authStore, PROVIDER_ID).length > 0;
  // The connection's token only: a token in the environment (COPILOT_GITHUB_TOKEN,
  // GH_TOKEN, GITHUB_TOKEN) never calls a provider (plan one-provider-connection, phase 7).
  if (!hasProfile) {
    return { githubToken: "", hasProfile };
  }

  // First usable account in account order: skips accounts off in Arc, paused in a router, turned off, suspended, or cooled.
  const profileId = resolveUsableAuthProfileOrder({
    store: authStore,
    provider: PROVIDER_ID,
    ignorePoolFence: true,
  })[0];
  const profile = profileId ? authStore.profiles[profileId] : undefined;
  // A token pasted on Accounts is stored as a key held in the Vault, which this synchronous read cannot open: the
  // catalog then names an individual plan's host, and each dispatch asks GitHub for the account's own
  // (`prepareRuntimeAuth`).
  if (profile?.type === "api_key") {
    return { githubToken: profile.key?.trim() ?? "", hasProfile }; // secret-scan-ok: runtime value, no literal
  }
  if (profile?.type !== "token") {
    return { githubToken: "", hasProfile };
  }
  const directToken = profile.token?.trim() ?? "";
  if (directToken) {
    return { githubToken: directToken, hasProfile };
  }
  const tokenRef = coerceSecretRef(profile.tokenRef);
  if (tokenRef?.source === "env" && tokenRef.id.trim()) {
    return {
      githubToken: (params.env[tokenRef.id] ?? process.env[tokenRef.id] ?? "").trim(),
      hasProfile,
    };
  }
  return { githubToken: "", hasProfile };
}

async function runGitHubCopilotAuth(ctx: ProviderAuthContext) {
  await ctx.prompter.note(
    [
      "This will open a GitHub device login to authorize Copilot.",
      "Requires an active GitHub Copilot subscription.",
    ].join("\n"),
    "GitHub Copilot",
  );

  if (!process.stdin.isTTY) {
    await ctx.prompter.note("GitHub Copilot login requires an interactive TTY.", "GitHub Copilot");
    return { profiles: [] };
  }

  try {
    await githubCopilotLoginCommand({ yes: true, profileId: "github-copilot:github" }, ctx.runtime);
  } catch (err) {
    await ctx.prompter.note(`GitHub Copilot login failed: ${String(err)}`, "GitHub Copilot");
    return { profiles: [] };
  }

  const authStore = ensureAuthProfileStore(undefined, {
    allowKeychainPrompt: false,
  });
  const credential = authStore.profiles["github-copilot:github"];
  if (!credential || credential.type !== "token") {
    return { profiles: [] };
  }

  const defaultModel = curatedDefaultModelRef(PROVIDER_ID);
  return {
    profiles: [
      {
        profileId: "github-copilot:github",
        credential,
      },
    ],
    ...(defaultModel ? { defaultModel } : {}),
  };
}

export default definePluginEntry({
  id: "github-copilot",
  name: "GitHub Copilot Provider",
  description: "Bundled GitHub Copilot provider plugin",
  register(api) {
    api.registerProvider({
      id: PROVIDER_ID,
      label: "GitHub Copilot",
      docsPath: "/providers/models",
      envVars: COPILOT_ENV_VARS,
      auth: [
        {
          id: "device",
          label: "GitHub device login",
          hint: "Browser device-code flow",
          kind: "device_code",
          run: async (ctx) => await runGitHubCopilotAuth(ctx),
        },
        // The way Accounts connects it: a fine-grained token with the Copilot Requests permission, pasted and kept in
        // the Vault like any key (lane O, 22 Nov 2026). Copilot CLI takes the same token.
        createProviderApiKeyAuthMethod({
          providerId: PROVIDER_ID,
          methodId: "token",
          label: "GitHub token",
          hint: "A fine-grained token with the Copilot Requests permission",
          optionKey: "githubCopilotToken",
          flagName: "--github-copilot-token",
          envVar: "COPILOT_GITHUB_TOKEN",
          promptMessage: "Enter a GitHub fine-grained token with the Copilot Requests permission",
          expectedProviders: [PROVIDER_ID],
          wizard: {
            choiceId: "github-copilot-token",
            choiceLabel: "GitHub Copilot token",
            groupId: "copilot",
            groupLabel: "Copilot",
            groupHint: "A GitHub token",
          },
        }),
      ],
      // A GitHub Copilot account is in GitHub Copilot CLI's own account pool by itself, as a Claude sign-in is in Claude
      // Code's: a Copilot CLI session on Arc's account then runs on it through Arc's endpoint (lane M, 22 Nov 2026).
      familyHarnesses: ["copilot"],
      wizard: {
        setup: {
          choiceId: "github-copilot",
          choiceLabel: "GitHub Copilot",
          choiceHint: "Device login with your GitHub account",
          methodId: "device",
        },
      },
      catalog: {
        order: "late",
        run: async (ctx) => {
          const { githubToken, hasProfile } = resolveFirstGithubToken({
            agentDir: ctx.agentDir,
            env: ctx.env,
          });
          if (!hasProfile && !githubToken) {
            return null;
          }
          let baseUrl = COPILOT_DEFAULT_API_BASE_URL;
          if (githubToken) {
            try {
              baseUrl = (await resolveCopilotApiBase({ githubToken })).baseUrl;
            } catch {
              baseUrl = COPILOT_DEFAULT_API_BASE_URL;
            }
          }
          // The models are the catalogue's github-copilot rows the connected accounts are served (their plans, from
          // GitHub's own model list; all of them until an account has GitHub's answer). An id the catalogue does not
          // name does not resolve: there is no stand-in.
          const served = copilotServedModels(ensureAuthProfileStore(ctx.agentDir, { allowKeychainPrompt: false }));
          return {
            provider: {
              baseUrl,
              models: curatedModelDefinitionsForProvider(PROVIDER_ID).filter((model) =>
                copilotModelServed(model.id, served),
              ),
            },
          };
        },
      },
      capabilities: {
        dropThinkingBlockModelHints: ["claude"],
      },
      // The GitHub token is the bearer, unchanged, at the host GitHub names for the account, which the read also
      // remembers for the dispatch seam and refreshes the account's paid-extra answer from (core's
      // providers/github-copilot-host.ts). Its integration header and Chat Completions compat are the seam's, on every
      // path (providers/provider-dispatch.ts).
      prepareRuntimeAuth: async (ctx) => {
        const resolved = await resolveCopilotApiBase({
          githubToken: ctx.apiKey,
          ...(ctx.profileId ? { profileId: ctx.profileId } : {}),
          ...(ctx.agentDir ? { agentDir: ctx.agentDir } : {}),
        });
        return { apiKey: resolved.token, baseUrl: resolved.baseUrl }; // secret-scan-ok: runtime value, no literal
      },
      usage: { authMode: "oauth-accounts" },
      resolveUsageAuth: async (ctx) => await ctx.resolveOAuthToken(),
      fetchUsageSnapshot: async (ctx) => await fetchCopilotUsage(ctx.token, ctx.timeoutMs, ctx.fetchFn),
      deviceSignIn: copilotDeviceSignIn,
      refreshOAuth: refreshGitHubCopilotOAuthCredential,
    });
  },
});

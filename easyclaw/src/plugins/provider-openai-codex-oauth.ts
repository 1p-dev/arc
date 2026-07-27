import type { AuthEvent, AuthPrompt, OAuthCredentials } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { ensureGlobalUndiciEnvProxyDispatcher } from "../infra/net/undici-global-dispatcher.js";
import type { RuntimeEnv } from "../runtime.js";
import type { WizardPrompter } from "../wizard/prompts.js";
import { createVpsAwareOAuthHandlers } from "./provider-oauth-flow.js";
import {
  formatOpenAIOAuthTlsPreflightFix,
  runOpenAIOAuthTlsPreflight,
} from "./provider-openai-codex-oauth-tls.js";

const manualInputPromptMessage = "Paste the authorization code (or full redirect URL):";

export async function loginOpenAICodexOAuth(params: {
  prompter: WizardPrompter;
  runtime: RuntimeEnv;
  isRemote: boolean;
  openUrl: (url: string) => Promise<void>;
  localBrowserMessage?: string;
}): Promise<OAuthCredentials | null> {
  const { prompter, runtime, isRemote, openUrl, localBrowserMessage } = params;

  // Ensure env-based proxy dispatcher is active before any outbound fetch calls,
  // including the TLS preflight check.
  ensureGlobalUndiciEnvProxyDispatcher();

  const preflight = await runOpenAIOAuthTlsPreflight();
  if (!preflight.ok && preflight.kind === "tls-cert") {
    const hint = formatOpenAIOAuthTlsPreflightFix(preflight);
    runtime.error(hint);
    await prompter.note(hint, "OAuth prerequisites");
    throw new Error(preflight.message);
  }

  await prompter.note(
    isRemote
      ? [
          "You are running in a remote/VPS environment.",
          "A URL will be shown for you to open in your LOCAL browser.",
          "After signing in, paste the redirect URL back here.",
        ].join("\n")
      : [
          "Browser will open for OpenAI authentication.",
          "If the callback doesn't auto-complete, paste the redirect URL.",
          "OpenAI OAuth uses localhost:1455 for the callback.",
        ].join("\n"),
    "OpenAI Codex OAuth",
  );

  const spin = prompter.progress("Starting OAuth flow…");
  try {
    const { onAuth: baseOnAuth, onPrompt } = createVpsAwareOAuthHandlers({
      isRemote,
      prompter,
      runtime,
      spin,
      openUrl,
      localBrowserMessage: localBrowserMessage ?? "Complete sign-in in browser…",
      manualPromptMessage: manualInputPromptMessage,
    });

    // pi 0.8x replaced loginOpenAICodex with the provider's OAuthAuth flow
    // driven through an AuthInteraction. The adapter below preserves the old
    // behaviour: browser flow on both paths, VPS pastes the code manually,
    // local waits for the loopback callback.
    const flow = builtinProviders().find((provider) => provider.id === "openai-codex")?.auth?.oauth;
    if (!flow) {
      throw new Error("openai-codex OAuth flow is unavailable in pi-ai");
    }
    const credential = await flow.login({
      prompt: async (p: AuthPrompt) => {
        if (p.type === "select") {
          return "browser";
        }
        if (isRemote) {
          return await onPrompt({ message: manualInputPromptMessage });
        }
        // Local: the loopback callback resolves the flow; park the manual-code
        // prompt until the flow aborts it, as the old onManualCodeInput:
        // undefined did.
        return await new Promise<string>((_resolve, reject) => {
          const abort = () => reject(new Error("manual code entry unused"));
          if (p.signal?.aborted) {
            abort();
            return;
          }
          p.signal?.addEventListener("abort", abort, { once: true });
        });
      },
      notify: (event: AuthEvent) => {
        if (event.type === "auth_url") {
          void baseOnAuth({ url: event.url });
          return;
        }
        if (event.type === "info") {
          spin.update(event.message);
        }
      },
    });
    spin.stop("OpenAI OAuth complete");
    const { type: _type, ...creds } = credential;
    return creds;
  } catch (err) {
    spin.stop("OpenAI OAuth failed");
    runtime.error(String(err));
    await prompter.note("Trouble with OAuth? See https://docs.openclaw.ai/start/faq", "OAuth help");
    throw err;
  }
}

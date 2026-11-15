import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { loadAuthProfileStoreForRuntime } from "../../agents/auth-profiles/store.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.js";
import { buildAllowedModelSet } from "../../agents/model-selection.js";
import { checkProviderAddress } from "../../agents/providers/account-test/address.js";
import { accountProviderFamily, testChatAccount } from "../../agents/providers/account-test/chat.js";
import { ACCOUNT_TEST_DEADLINE_MS, type AccountTestResult } from "../../agents/providers/account-test/contract.js";
import { findProviderOwnTest } from "../../agents/providers/account-test/own-tests.js";
import { runAccountTest } from "../../agents/providers/account-test/run.js";
import { providerEndpoint, resolveAccountConnection } from "../../agents/providers/provider-access.js";
import { selectProviderTestModel } from "../../canon/test-model.js";
import { loadConfig } from "../../config/config.js";
import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { testMemoryAccount } from "../../memory-providers/accounts/test.js";
import { isMemoryProviderId } from "../../memory-providers/types.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

const log = createSubsystemLogger("account-test");

function requiredString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** A provider id as the stores spell one: it also goes into the journal line, so nothing else is let in. */
const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** An account id: an auth-profile id (`brave:default`) or a memory account's id (`fold-cloud:<uuid>`). */
const ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9._:@+-]{0,199}$/;

/**
 * The provider's cheapest chat row, as `models.list` stamps it for the page
 * (canon test-model.ts), under the provider's id or, for Google AI Studio,
 * either of its two ids.
 */
function chatModelFor(catalog: ModelCatalogEntry[], provider: string): { provider: string; model: string } | undefined {
  const family = accountProviderFamily(provider);
  const ids = family === "google-ai-studio" ? [provider, "google", "gemini"] : [provider];
  for (const id of ids) {
    const pick = selectProviderTestModel(catalog, id);
    if (pick) {
      return { provider: pick.provider, model: pick.id };
    }
  }
  return undefined;
}

/** One line per test, for the journal: never a key, never the provider's words. */
function logResult(result: AccountTestResult): void {
  log.info(
    `evt=account-test provider=${result.provider} via=${result.via} ok=${result.ok} reason=${result.reason ?? "none"} ms=${result.latencyMs}`,
  );
}

/**
 * `providers.testAccount`: Test on the Accounts page, for every account it
 * lists. The provider decides how its account is tested (account-test/
 * contract.ts): a chat with its cheapest model, its own check, or whether its
 * address answers, and the answer says which ran. A failed test is an answer
 * (`result.ok: false`), never an error. Write scope, because a test can spend
 * a request.
 *
 * `account` is the auth-profile id of an AI account, or a memory account's id
 * for a memory provider (`fold-cloud`, `fold-community`). Without it (a row
 * with no stored account, such as a local endpoint that runs with no key) the
 * chat test runs unpinned, else the address is checked.
 */
export const accountTestHandlers: GatewayRequestHandlers = {
  "providers.testAccount": async ({ params, respond, context }) => {
    const provider = requiredString(params.provider);
    const account = requiredString(params.account) || undefined;
    if (!PROVIDER_ID.test(provider)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "providers.testAccount needs a provider id"));
      return;
    }
    if (account !== undefined && !ACCOUNT_ID.test(account)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "providers.testAccount account is not an account id"),
      );
      return;
    }
    try {
      if (isMemoryProviderId(provider)) {
        if (!account) {
          respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "providers.testAccount needs account"));
          return;
        }
        const result = await testMemoryAccount({ provider, id: account });
        logResult(result);
        respond(true, { result }, undefined);
        return;
      }

      const store = loadAuthProfileStoreForRuntime();
      const credential = account ? store.profiles[account] : undefined;
      if (account && (!credential || accountProviderFamily(credential.provider) !== accountProviderFamily(provider))) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "providers.testAccount account does not belong to provider"),
        );
        return;
      }
      const cfg = loadConfig();
      const agentDir = resolvePlayerOneCodingAgentDir();
      const catalog = await context.loadGatewayModelCatalog();
      // The rows the page lists (models.list), so the test talks to a model the operator can see.
      const { allowedCatalog } = buildAllowedModelSet({ cfg, catalog });
      const listed = allowedCatalog.length > 0 ? allowedCatalog : catalog;
      const result = await runAccountTest(
        { provider, ...(account ? { account } : {}) },
        {
          chatModel: (id) => chatModelFor(listed, id),
          chatTest: ({ provider: modelProvider, model }) =>
            testChatAccount({ provider, modelProvider, model, profileId: account, credential }),
          ownTest: (id) => findProviderOwnTest(id, cfg),
          connection: (id, profileId) => resolveAccountConnection({ provider: id, profileId, cfg, agentDir }),
          address: (id, signal) => checkProviderAddress(providerEndpoint(id), { signal }),
          now: () => Date.now(),
          deadlineMs: ACCOUNT_TEST_DEADLINE_MS,
        },
      );
      logResult(result);
      respond(true, { result }, undefined);
    } catch (error) {
      if (error instanceof FoldSourcesError) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, error.message));
        return;
      }
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.UNAVAILABLE,
          redactSensitiveText(error instanceof Error ? error.message : String(error), { mode: "tools" }),
        ),
      );
    }
  },
};

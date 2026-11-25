import { getAcpSessionManager } from "../../acp/control-plane/manager.js";
import { listAcpSessionEntries } from "../../acp/runtime/session-meta.js";
import { HARNESS_NAME_PATTERN } from "../../agents/harness-scope.js";
import { isBillingPhrase } from "../../canon/billing-phrase.js";
import { loadConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { listLiveSeatKeys } from "../../seat-keys/store.js";
import { isChatGenerationTrashed } from "../../trash/store.js";
import { harnessDefinitionOf } from "../../canon/harnesses/index.js";
import { defaultHarnessPoolEditDeps, editHarnessPool, type HarnessPoolEdit } from "../harness-pool/edits.js";
import { writeHarnessSetting } from "../harness-pool/reporting-store.js";
import { defaultHarnessPoolViewDeps, readHarnessPoolView } from "../harness-pool/view.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { isOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandler, GatewayRequestHandlers } from "./types.js";

/**
 * The Admin Harnesses page's read of one harness's pool (`harness-pool/view.ts`): its routing rule, its own list of
 * accounts and where each stands, what could be added, and its live sessions with the account each is on.
 * READ-scoped: it carries no credential, and changes nothing. The page writes the rule through `routing.set`.
 *
 * And the list's three edits (`harness-pool/edits.ts`), which the page and the `harness_pools` tool call: add an
 * account (at a place in the list, or the end), take one out, set the order. Anyone with the method may make them,
 * except that an account that can bill goes in only with the operator's yes: their own add from the page, which is
 * recorded as their yes, or their Allow on the `harness-pool` card an agent raises (applied in the gateway, not here).
 *
 * And its two settings (`harness-pool/reporting.ts`): whether its sessions report to its maker, and load its maker's
 * connectors (`harnesses.settings.set`: on, off, or back to the default, off). The page sets them
 * for the operator; the `harness_pools` tool only on the operator's own message in the turn, checked in the tool.
 */

function isTrashed(sessionKey: string, sessionId: string): boolean {
  try {
    return isChatGenerationTrashed(sessionKey, sessionId);
  } catch {
    return false;
  }
}

const log = createSubsystemLogger("gateway/harness-pool");

const PROFILE_ID = /^[^\s]{1,200}$/u;

function harnessOf(params: Record<string, unknown>): string | undefined {
  const harness = typeof params.harness === "string" ? params.harness.trim().toLowerCase() : "";
  return HARNESS_NAME_PATTERN.test(harness) ? harness : undefined;
}

function profileOf(params: Record<string, unknown>): string | undefined {
  const profileId = typeof params.profileId === "string" ? params.profileId.trim() : "";
  return PROFILE_ID.test(profileId) ? profileId : undefined;
}

/** The edit the params name, or the reason they name none. */
function editOf(method: string, params: Record<string, unknown>): HarnessPoolEdit | string {
  if (method === "harnesses.pool.order") {
    const order = Array.isArray(params.order) ? params.order : undefined;
    return order && order.length <= 200 && order.every((id) => typeof id === "string" && PROFILE_ID.test(id))
      ? { action: "order", order: order as string[] }
      : "harnesses.pool.order needs order: the list's account ids in the order to try them";
  }
  const profileId = profileOf(params);
  if (!profileId) {
    return `${method} needs profileId: an account id`;
  }
  if (method === "harnesses.pool.remove") {
    return { action: "remove", profileId };
  }
  const position = params.position;
  if (position !== undefined && !(typeof position === "number" && Number.isInteger(position) && position >= 0)) {
    return "harnesses.pool.add's position is a place in the list, from 0";
  }
  return { action: "add", profileId, ...(position !== undefined ? { position } : {}) };
}

const editHandler =
  (method: "harnesses.pool.add" | "harnesses.pool.remove" | "harnesses.pool.order"): GatewayRequestHandler =>
  async ({ params, respond, client }) => {
    const harness = harnessOf(params);
    const edit = editOf(method, params);
    if (!harness || typeof edit === "string") {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          harness ? (edit as string) : `${method} needs a harness name, such as claude or codex`,
        ),
      );
      return;
    }
    try {
      const operator = isOperatorCaller(client);
      const outcome = editHarnessPool({
        harness,
        edit,
        // The operator's own add is their yes, for how the page showed the account billing (`phrase`, when it sends it);
        // anyone else's add of an account that can bill is refused here, and an agent asks on a card instead.
        ...(operator && edit.action === "add"
          ? { yes: { via: "page" as const, ...(isBillingPhrase(params.phrase) ? { phrase: params.phrase } : {}) } }
          : {}),
        deps: defaultHarnessPoolEditDeps(loadConfig()),
      });
      if (!outcome.ok) {
        respond(
          false,
          { code: outcome.code, ...(outcome.phrase ? { phrase: outcome.phrase } : {}) },
          errorShape(ErrorCodes.INVALID_REQUEST, outcome.message),
        );
        return;
      }
      if (outcome.changed) {
        log.info(
          `evt=harness-pool-edited harness=${harness} action=${edit.action}${edit.action === "order" ? "" : ` profile=${edit.profileId}`} by=${operator ? "operator" : "agent"}`,
        );
      }
      respond(true, { ok: true, harness, changed: outcome.changed, list: outcome.list }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  };

const SETTINGS = ["reporting", "connectors"] as const;
const SETTING_VALUES = ["on", "off", "default"] as const;

const setSetting: GatewayRequestHandler = async ({ params, respond, client }) => {
  const harness = harnessOf(params);
  const definition = harness ? harnessDefinitionOf(harness) : undefined;
  const setting = SETTINGS.find((one) => one === params.setting);
  const value = SETTING_VALUES.find((one) => one === params.value);
  const problem = !harness
    ? "harnesses.settings.set needs a harness name, such as claude or codex"
    : !definition
      ? `harnesses.settings.set: Arc defines no harness ${harness}`
      : !setting
        ? "harnesses.settings.set needs setting: reporting or connectors"
        : !value
          ? "harnesses.settings.set needs value: on, off, or default"
          : setting === "reporting" && !("off" in definition.reporting)
            ? `${definition.displayName} sends no reports of its own: there is nothing to turn off`
            : setting === "connectors" && !definition.connectors
              ? `${definition.displayName} loads no connectors of its own: there is nothing to turn off`
              : undefined;
  if (problem || !harness || !setting || !value) {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, problem ?? "harnesses.settings.set: bad params"));
    return;
  }
  try {
    writeHarnessSetting(harness, setting, value);
    log.info(
      `evt=harness-setting-set harness=${harness} setting=${setting} value=${value} by=${isOperatorCaller(client) ? "operator" : "agent"}`,
    );
    respond(true, { ok: true, harness, setting, value }, undefined);
  } catch (err) {
    respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
  }
};

export const harnessesHandlers: GatewayRequestHandlers = {
  "harnesses.settings.set": setSetting,
  "harnesses.pool.add": editHandler("harnesses.pool.add"),
  "harnesses.pool.remove": editHandler("harnesses.pool.remove"),
  "harnesses.pool.order": editHandler("harnesses.pool.order"),
  "harnesses.pool.get": async ({ params, respond }) => {
    const harness = typeof params.harness === "string" ? params.harness.trim().toLowerCase() : "";
    if (!HARNESS_NAME_PATTERN.test(harness)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "harnesses.pool.get needs a harness name, such as claude or codex"),
      );
      return;
    }
    try {
      const cfg = loadConfig();
      const view = await readHarnessPoolView(
        harness,
        defaultHarnessPoolViewDeps(cfg, {
          // The harness's own rows only, before the trash check, which is a read per row.
          sessions: async () =>
            (await listAcpSessionEntries({ cfg })).flatMap(({ sessionKey, entry, acp }) =>
              entry && acp?.agent?.trim().toLowerCase() === harness && !isTrashed(sessionKey, entry.sessionId)
                ? [{ sessionKey, entry, acp }]
                : [],
            ),
          seatKeysOf: (sessionKey) => listLiveSeatKeys({ sessionKey }).map((seat) => seat.keyId),
          hasLiveTurn: (sessionKey) => getAcpSessionManager().hasLiveTurn(sessionKey),
        }),
      );
      respond(true, view, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
};

import {
  appCallProject,
  appConnectionOf,
  type AppMarkedClient,
  appTurnIsOutside,
} from "../../apps/permissions/index.js";
import { hasOwnerApiKeyScope } from "../../canon/api-key-scopes.js";
import { readFlowRunStarterOrigin } from "../../flowdown/builds/maker-origin.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";
import { isPlatformCallerClient, type PlatformCallerMarkedClient } from "../platform-caller.js";

/**
 * Flow-run starter identity and origin helpers shared by gateway RPC handlers
 * (`flowRuntimeGateway.ts` and `flowTriggerRuntime.ts`). Kept as a small leaf
 * module so trigger RPC paths do not pull in the build gateway or its artifact
 * security scanner.
 */

export type FlowGatewayClient = AppMarkedClient &
  PlatformCallerMarkedClient & {
    internal?: {
      apiKeyCaller?: { scopes?: readonly string[] } | null;
    };
  };

export function isNonOwnerApiKeyClient(client?: FlowGatewayClient | null): boolean {
  const caller = client?.internal?.apiKeyCaller;
  if (!caller) {
    return false;
  }
  const scopes = Array.isArray(caller.scopes) ? caller.scopes : [];
  return !hasOwnerApiKeyScope(scopes);
}

/**
 * A gateway caller's params, without what only the local bridge may say: `__grantValidated` marks a call whose runtime
 * grant the bridge checked against the run (`flowdown/runtime/local-bridge.ts`), and it earns that run's maker stamp
 * (`flowRunInputProvenance`). A gateway caller states it for nothing.
 */
export function gatewayRuntimeParams(
  params: Record<string, unknown> | undefined,
  client?: FlowGatewayClient | null,
): Record<string, unknown> {
  const {
    __grantValidated: _bridgeOnly,
    __startedByApp: _runtimeOnly,
    __starterOrigin: _starterOnly,
    __artifactAllowed: _artifactOnly,
    __appProjectId: _appProjectOnly,
    ...rest
  } = params ?? {};
  // An app whose turns are outside (`appTurnIsOutside`), as the connect handler marked it (`client.internal.app`), never
  // as the caller says. This installation's own apps act as the owner, so their runs start as the operator's do.
  if (appTurnIsOutside(client)) {
    const app = appConnectionOf(client);
    return {
      ...rest,
      __startedByApp: true,
      ...(app ? { __appProjectId: appCallProject(app) } : {}),
    };
  }
  // A non-owner API key (without `mcp.owner`) or software platform caller starting a flow run cannot borrow an
  // operator-built flow's owner flag.
  if (isNonOwnerApiKeyClient(client) || isPlatformCallerClient(client)) {
    return { ...rest, __starterOrigin: "api" };
  }
  return rest;
}

/**
 * The origin that caps a run's build maker (`flow_runs.starterOrigin`): `api` for a run an outside app or non-owner
 * API key starts, the parent's cap for a child run, none otherwise.
 */
export function flowRunStarterOrigin(params: Record<string, unknown>): MessageOrigin | null {
  if (params.__startedByApp === true) {
    return "api";
  }
  if (typeof params.__starterOrigin === "string" && params.__starterOrigin !== "operator") {
    return params.__starterOrigin as MessageOrigin;
  }
  const parent = typeof params.parentRunId === "string" ? params.parentRunId : undefined;
  return (parent ? readFlowRunStarterOrigin(parent) : undefined) ?? null;
}

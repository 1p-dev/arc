import http from "node:http";
import { shortenOwnerFailureIn } from "../../sessions/owner-failure-text.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { appendRuntimeEvent } from "../store/runs.js";
import { type FlowRuntimeGrantRefusal, type FlowRuntimeGrantWarning, validateFlowRuntimeGrant } from "./grants.js";
import { validateFlowProviderGrant } from "./provider-grants.js";

export type FlowRuntimeMethodHandler = (params: Record<string, unknown>) => Promise<unknown>;

interface BridgeState {
  server: http.Server;
  endpoint: string;
  handlers: Map<string, FlowRuntimeMethodHandler>;
}

/**
 * ONE bridge per process, and every piece of its state with it.
 *
 * The bridge is a real HTTP server that a compiled flow artifact -- a separate
 * OS process -- calls back into. Through the seam this module is evaluated
 * twice, and the halves sit on opposite sides of that line: the artifact runner
 * and the provider supervisor start it and register handlers, while the runtime
 * runtime and the healing sweep read what it recorded.
 *
 * Split, every part fails differently and none of them loudly. Two `bridge`
 * slots means a SECOND HTTP server on a second port, so the endpoint handed to
 * the artifact belongs to a server with no handlers -- every callback answers
 * "unknown method". Two `starting` latches means the start race the latch
 * exists to prevent happens anyway. Two handler maps means a method registered
 * in one graph is missing in the other. And two refusal maps means the bridge
 * records a caller-input refusal that healing never sees, so a run that asked
 * for a chat that does not exist gets a healing pass costing minutes to
 * conclude what the 422 already said (#599).
 */
interface LocalBridgeState {
  bridge: BridgeState | null;
  starting: Promise<BridgeState> | null;
  registeredHandlers: Map<string, FlowRuntimeMethodHandler>;
  callerInputRefusals: Map<string, { error: string; message: string }>;
}

const LOCAL_BRIDGE_KEY = Symbol.for("player-one.flowdown.runtime.local-bridge");

function bridgeState(): LocalBridgeState {
  return resolveGlobalSingleton<LocalBridgeState>(LOCAL_BRIDGE_KEY, () => ({
    bridge: null,
    starting: null,
    registeredHandlers: new Map(),
    callerInputRefusals: new Map(),
  }));
}

/**
 * The last caller-input refusal the bridge answered, per run (#599).
 *
 * Healing exists to repair an artifact that is wrong. A caller-input error is
 * not that: the flow asked for something that does not exist, and no rewrite of
 * the artifact makes the chat come back. Running a pass anyway costs minutes and
 * can only conclude what the 422 already said, so the trail should read refusal
 * rather than `healing_requested`.
 *
 * In memory on purpose: the bridge and the run live in one process, and if that
 * process is gone so is the run. Bounded by deletion on read.
 */
// Storage lives on the process-wide slot above; this is the accessor.
function callerInputRefusalMap(): Map<string, { error: string; message: string }> {
  return bridgeState().callerInputRefusals;
}

/** Test seam: record a refusal as the bridge's catch would, so the
 *  bridge-records-then-healing-reads path can be exercised whole. */
export function recordCallerInputRefusalForTests(runId: string, refusal: { error: string; message: string }): void {
  callerInputRefusalMap().set(runId, refusal);
}

/** Read and clear the refusal recorded for a run, if any. */
export function takeCallerInputRefusal(runId: string): { error: string; message: string } | null {
  const found = callerInputRefusalMap().get(runId) ?? null;
  if (found) {
    callerInputRefusalMap().delete(runId);
  }
  return found;
}

export function registerFlowRuntimeLocalBridgeHandlers(handlers: Map<string, FlowRuntimeMethodHandler>): void {
  const state = bridgeState();
  for (const [method, handler] of handlers) {
    state.registeredHandlers.set(method, handler);
  }
  if (state.bridge) {
    state.bridge.handlers = state.registeredHandlers;
  }
}

export function startFlowRuntimeLocalBridge(
  handlers: Map<string, FlowRuntimeMethodHandler>,
  logger?: { warn?: (message: string) => void; info?: (message: string) => void },
): Promise<string> {
  registerFlowRuntimeLocalBridgeHandlers(handlers);
  const state = bridgeState();
  if (state.bridge) {
    state.bridge.handlers = state.registeredHandlers;
    return Promise.resolve(state.bridge.endpoint);
  }
  if (state.starting) {
    return state.starting.then((started) => {
      started.handlers = state.registeredHandlers;
      return started.endpoint;
    });
  }

  const pending = new Promise<BridgeState>((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      // Captured out here so the catch below can record a refusal against the
      // run: `params` is scoped to the try, and the catch is not inside it.
      let requestRunId: string | null = null;
      if (req.method !== "POST") {
        writeJson(res, 405, { ok: false, error: { message: "method not allowed" } });
        return;
      }

      try {
        const body = await readRequestBody(req);
        const parsed = JSON.parse(body || "{}") as Record<string, unknown>;
        const method = typeof parsed.method === "string" ? parsed.method : "";
        const params = isPlainObject(parsed.params) ? parsed.params : {};
        requestRunId = typeof params.runId === "string" ? params.runId : null;
        const grantId =
          typeof req.headers["x-flowdown-grant"] === "string"
            ? req.headers["x-flowdown-grant"]
            : typeof params.capabilityGrant === "string"
              ? params.capabilityGrant
              : "";
        const grantCheck = validateBridgeGrant({ grantId, method, payload: params });
        if (!grantCheck.ok) {
          if (grantCheck.refusal) {
            recordGrantRefusal(grantCheck.refusal, grantCheck.status, grantCheck.message);
          }
          writeJson(res, grantCheck.status, { ok: false, error: { message: grantCheck.message } });
          return;
        }
        if (grantCheck.warning) {
          recordGrantWarning(grantCheck.warning);
        }
        const handler = bridgeState().bridge?.handlers.get(method);
        if (!handler) {
          writeJson(res, 404, {
            ok: false,
            error: { message: `unknown runtime method: ${method}` },
          });
          return;
        }
        // Strip every `__`-prefixed internal key so a child flow cannot forge
        // owner authority, caller provenance, or future gateway-stamped flags
        // over the local bridge before `__grantValidated` is stamped (T-1208).
        const safeParams: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(params)) {
          if (!key.startsWith("__")) {
            safeParams[key] = value;
          }
        }
        const payload = await handler({
          ...safeParams,
          capabilityGrant: req.headers["x-flowdown-grant"],
          __grantValidated: true,
        });
        // Handlers sometimes return {error, message} envelopes to signal a
        // controlled failure (e.g. send_failed, no_destination, run_not_found).
        // Surface those as HTTP 500 with the error shape; otherwise the SDK
        // sees ok:true and returns the envelope as the success payload —
        // the artifact then destructures undefined fields out of it and
        // crashes downstream with a confusing error. Mirror the
        // runtime-side isErrorEnvelope check in registerRuntimeMethod.
        if (isErrorEnvelope(payload)) {
          writeJson(res, 500, { ok: false, error: payload });
          return;
        }
        writeJson(res, 200, { ok: true, payload });
      } catch (err) {
        const mapped = classifyBridgeThrow(err);
        if (mapped.status >= 400 && mapped.status < 500 && mapped.error.error) {
          if (requestRunId) {
            callerInputRefusalMap().set(requestRunId, {
              error: mapped.error.error,
              message: mapped.error.message,
            });
          }
        }
        writeJson(res, mapped.status, { ok: false, error: mapped.error });
      }
    });

    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("flow runtime bridge did not bind to a TCP port"));
        return;
      }
      const started: BridgeState = {
        server,
        endpoint: `http://127.0.0.1:${address.port}`,
        handlers: state.registeredHandlers,
      };
      state.bridge = started;
      logger?.info?.(`[flow-runtime] local bridge listening on ${started.endpoint}`);
      resolve(started);
    });
  });

  state.starting = pending.finally(() => {
    state.starting = null;
  });

  return pending.then((state) => state.endpoint);
}

/**
 * Decide the HTTP status and envelope for an error thrown out of a bridge
 * handler (#597).
 *
 * A TYPED CALLER-INPUT error is a permanent, caller-side condition, not an
 * internal fault, and must not go out as a 500. `SessionInputTargetNotFoundError`
 * means the target chat does not exist; `session-input-delivery.md` defines it as
 * permanent rather than retryable. When the bridge sent it as a 500 the artifact
 * saw an internal failure, crashed unhandled, and a healing pass ran that could
 * not possibly help. A 4xx with a machine-readable `error` code makes it
 * distinguishable from a genuine fault -- the same envelope shape the deliberate
 * `isErrorEnvelope` block uses for a controlled failure.
 *
 * Matched by `name`, the way `job-completion-turn.ts` already identifies this
 * same error across the plugin/runtime boundary, so no cross-package type
 * import is added. The set is the one known permanent caller-input error today;
 * a sibling is a one-line addition, not a new taxonomy.
 *
 * 422, not 404: the bridge already answers 404 for an unknown runtime method, so
 * 404 would be ambiguous. 422 is "well-formed request, referent does not exist".
 *
 * This changes the STATUS and the envelope only. The runtime transports still
 * throw on any non-2xx (`if (!response.ok) throw`), so the artifact still
 * crashes on this today; surfacing a 4xx as a catchable refusal it can act on is
 * a separate, larger change to the runtime lib (#599), filed not built.
 */
const PERMANENT_CALLER_INPUT_ERROR_NAMES = new Set(["SessionInputTargetNotFoundError"]);

export function classifyBridgeThrow(err: unknown): {
  status: number;
  error: { error?: string; message: string };
} {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof Error && PERMANENT_CALLER_INPUT_ERROR_NAMES.has(err.name)) {
    return { status: 422, error: { error: "session_target_not_found", message } };
  }
  return { status: 500, error: { message } };
}

function isErrorEnvelope(value: unknown): value is { error: string; message: string } {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof (value as { error?: unknown }).error === "string" &&
    typeof (value as { message?: unknown }).message === "string" &&
    !("correlationId" in value)
  );
}

/**
 * Put a refused call on its run's record (#919). Only a refusal the grant
 * attributes to its own run arrives here, never a runId a caller merely
 * supplied. The artifact usually dies of the 403, and its run then ends
 * `exit_1`; this event is what lets acceptance, and anyone reading the run,
 * say which call was refused and how to fix it. Best effort: the 403 is the
 * answer either way.
 */
function recordGrantRefusal(refusal: FlowRuntimeGrantRefusal, status: number, message: string): void {
  try {
    appendRuntimeEvent(refusal.runId, "runtime_grant_refused", {
      method: refusal.method,
      agentId: refusal.agentId,
      status,
      message,
    });
  } catch {
    // the run row has gone; the refusal is still answered
  }
}

/** Note on the run that a call went past a limit of its grant. Best effort: the call goes ahead either way. */
function recordGrantWarning(warning: FlowRuntimeGrantWarning): void {
  try {
    appendRuntimeEvent(warning.runId, "runtime_log", {
      level: "warn",
      message: warning.message,
      data: { method: warning.method },
    });
  } catch {
    // the run row has gone; the call is still answered
  }
}

function validateBridgeGrant(params: {
  grantId: string;
  method: string;
  payload: Record<string, unknown>;
}):
  | { ok: true; warning?: FlowRuntimeGrantWarning }
  | { ok: false; status: number; message: string; refusal?: FlowRuntimeGrantRefusal } {
  const runtime = validateFlowRuntimeGrant(params);
  if (runtime.ok) {
    return { ok: true, warning: runtime.warning };
  }
  const provider = validateFlowProviderGrant(params);
  if (provider.ok) {
    return { ok: true };
  }
  return runtime.status === 401 && provider.status !== 401 ? provider : runtime;
}

export function getFlowRuntimeLocalBridgeHandlerForTests(method: string): FlowRuntimeMethodHandler | undefined {
  return bridgeState().registeredHandlers.get(method);
}

export async function getFlowRuntimeLocalBridgeEndpoint(): Promise<string> {
  const state = bridgeState();
  if (state.bridge) {
    return state.bridge.endpoint;
  }
  if (state.starting) {
    return (await state.starting).endpoint;
  }
  throw new Error("flow runtime local bridge has not been started");
}

async function readRequestBody(req: http.IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of req) {
    body += chunk.toString("utf8");
  }
  return body;
}

function writeJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(shortenOwnerFailureIn(payload)));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

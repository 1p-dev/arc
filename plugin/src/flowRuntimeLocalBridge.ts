import http from "node:http";
import { validateFlowRuntimeGrant } from "./flowRuntimeGrants.js";
import { validateFlowProviderGrant } from "./flowProviderGrants.js";

export type FlowRuntimeMethodHandler = (params: Record<string, unknown>) => Promise<unknown>;

interface BridgeState {
  server: http.Server;
  endpoint: string;
  handlers: Map<string, FlowRuntimeMethodHandler>;
}

let bridge: BridgeState | null = null;
let starting: Promise<BridgeState> | null = null;
const registeredHandlers = new Map<string, FlowRuntimeMethodHandler>();

export function registerFlowRuntimeLocalBridgeHandlers(
  handlers: Map<string, FlowRuntimeMethodHandler>,
): void {
  for (const [method, handler] of handlers) {
    registeredHandlers.set(method, handler);
  }
  if (bridge) bridge.handlers = registeredHandlers;
}

export function startFlowRuntimeLocalBridge(
  handlers: Map<string, FlowRuntimeMethodHandler>,
  logger?: { warn?: (message: string) => void; info?: (message: string) => void },
): Promise<string> {
  registerFlowRuntimeLocalBridgeHandlers(handlers);
  if (bridge) {
    bridge.handlers = registeredHandlers;
    return Promise.resolve(bridge.endpoint);
  }
  if (starting) {
    return starting.then((state) => {
      state.handlers = registeredHandlers;
      return state.endpoint;
    });
  }

  const pending = new Promise<BridgeState>((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      if (req.method !== "POST") {
        writeJson(res, 405, { ok: false, error: { message: "method not allowed" } });
        return;
      }

      try {
        const body = await readRequestBody(req);
        const parsed = JSON.parse(body || "{}") as Record<string, unknown>;
        const method = typeof parsed.method === "string" ? parsed.method : "";
        const params = isPlainObject(parsed.params) ? parsed.params as Record<string, unknown> : {};
        const grantId = typeof req.headers["x-flowdown-grant"] === "string"
          ? req.headers["x-flowdown-grant"]
          : typeof params.capabilityGrant === "string"
            ? params.capabilityGrant
            : "";
        const grantCheck = validateBridgeGrant({ grantId, method, payload: params });
        if (!grantCheck.ok) {
          writeJson(res, grantCheck.status, { ok: false, error: { message: grantCheck.message } });
          return;
        }
        const handler = bridge?.handlers.get(method);
        if (!handler) {
          writeJson(res, 404, { ok: false, error: { message: `unknown runtime method: ${method}` } });
          return;
        }
        const payload = await handler({
          ...params,
          capabilityGrant: req.headers["x-flowdown-grant"],
          __grantValidated: true,
        });
        // Handlers sometimes return {error, message} envelopes to signal a
        // controlled failure (e.g. send_failed, no_destination, run_not_found).
        // Surface those as HTTP 500 with the error shape; otherwise the SDK
        // sees ok:true and returns the envelope as the success payload —
        // the artifact then destructures undefined fields out of it and
        // crashes downstream with a confusing error. Mirror the
        // gateway-side isErrorEnvelope check in registerRuntimeMethod.
        if (isErrorEnvelope(payload)) {
          writeJson(res, 500, { ok: false, error: payload });
          return;
        }
        writeJson(res, 200, { ok: true, payload });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        writeJson(res, 500, { ok: false, error: { message } });
      }
    });

    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("flow runtime bridge did not bind to a TCP port"));
        return;
      }
      bridge = {
        server,
        endpoint: `http://127.0.0.1:${address.port}`,
        handlers: registeredHandlers,
      };
      logger?.info?.(`[flow-runtime] local bridge listening on ${bridge.endpoint}`);
      resolve(bridge);
    });
  });

  starting = pending.finally(() => {
    starting = null;
  });

  return pending.then((state) => state.endpoint);
}

function isErrorEnvelope(value: unknown): value is { error: string; message: string } {
  return !!value
    && typeof value === "object"
    && !Array.isArray(value)
    && typeof (value as { error?: unknown }).error === "string"
    && typeof (value as { message?: unknown }).message === "string"
    && !("correlationId" in (value as object));
}

function validateBridgeGrant(params: {
  grantId: string;
  method: string;
  payload: Record<string, unknown>;
}): { ok: true } | { ok: false; status: number; message: string } {
  const runtime = validateFlowRuntimeGrant(params);
  if (runtime.ok) return { ok: true };
  const provider = validateFlowProviderGrant(params);
  if (provider.ok) return { ok: true };
  return runtime.status === 401 && provider.status !== 401 ? provider : runtime;
}

export function getFlowRuntimeLocalBridgeHandlerForTests(
  method: string,
): FlowRuntimeMethodHandler | undefined {
  return registeredHandlers.get(method);
}

export async function getFlowRuntimeLocalBridgeEndpoint(): Promise<string> {
  if (bridge) return bridge.endpoint;
  if (starting) return (await starting).endpoint;
  throw new Error("flow runtime local bridge has not been started");
}

async function readRequestBody(req: http.IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of req) body += chunk.toString("utf8");
  return body;
}

function writeJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(payload));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

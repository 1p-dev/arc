/**
 * How the CLI's `agents delete` finds this instance's gateway and asks it to
 * do the delete.
 *
 * THREE ANSWERS, NOT TWO. The stores a delete writes are the gateway's while
 * it runs, so the command deletes by itself only when no gateway is there.
 * As first built, any failure of the probe was read as "no gateway", and that
 * included a gateway that was up and refused the command: no credential the
 * CLI could read, a wrong one, or five seconds without an answer. The command
 * then opened the orchestration store beside it and left its caches holding
 * the deleted agent. So a failed probe is followed by the one question that
 * settles it, whether anything accepts a connection where the gateway
 * listens, and only a refused connection is "absent".
 *
 * A config in remote mode names a gateway that is not this instance's, so it
 * is never asked and reads as absent: the command edits the local config, as
 * it always has.
 */
import net from "node:net";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveGatewayPort } from "../config/paths.js";
import { formatErrorMessage } from "../infra/errors.js";

export type GatewayRequest = { config: PlayerOneConfig; method: string; params?: unknown; timeoutMs: number };

/** One request to this instance's gateway. Rejects when none answers, or with the gateway's refusal. */
export type AskGateway = (request: GatewayRequest) => Promise<unknown>;

/** Where this instance's gateway listens, and whether anything accepts a connection there. */
export type GatewayListener = { at: string; listens: boolean };

export type GatewayDeleteDeps = {
  askGateway?: AskGateway;
  gatewayListener?: (config: PlayerOneConfig) => Promise<GatewayListener>;
};

export type GatewayPresence =
  | { is: "answering" }
  | { is: "absent" }
  /** Something listens where the gateway does and did not answer the probe. */
  | { is: "not-answering"; at: string; why: string };

/** Loopback, so "nothing is listening" comes back at once; this bounds a gateway too busy to say it is there. */
const GATEWAY_PROBE_TIMEOUT_MS = 5_000;
/** A loopback connect is refused or accepted in milliseconds; silence past this is not a refusal. */
const LISTENER_CHECK_TIMEOUT_MS = 2_000;
/** The delete moves the agent's workspace and transcripts into the trash, which can take a while on a large one. */
const GATEWAY_DELETE_TIMEOUT_MS = 120_000;

// Imported here so the gateway client is loaded only by a delete.
export async function askLocalGateway(request: GatewayRequest): Promise<unknown> {
  const { callGateway } = await import("../gateway/call.js");
  const { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } = await import("../utils/message-channel.js");
  return await callGateway({ ...request, clientName: GATEWAY_CLIENT_NAMES.CLI, mode: GATEWAY_CLIENT_MODES.CLI });
}

/** The address the gateway client dials for this config, or loopback on the configured port when that cannot be said. */
async function gatewayAddress(config: PlayerOneConfig): Promise<{ host: string; port: number }> {
  try {
    const { buildGatewayConnectionDetails } = await import("../gateway/call.js");
    const url = new URL(buildGatewayConnectionDetails({ config }).url);
    const port = Number(url.port);
    if (Number.isInteger(port) && port > 0) {
      return { host: url.hostname.replace(/^\[|\]$/gu, ""), port };
    }
  } catch {
    // The same failure stopped the probe before it dialed; the port is still the place to look.
  }
  return { host: "127.0.0.1", port: resolveGatewayPort(config) };
}

/**
 * Whether anything accepts a connection where this instance's gateway
 * listens. Only a refused connection says nothing does: any other failure,
 * and silence, could be a gateway, and is answered as one.
 */
export async function findGatewayListener(config: PlayerOneConfig): Promise<GatewayListener> {
  const { host, port } = await gatewayAddress(config);
  const listens = await new Promise<boolean>((resolve) => {
    const socket = net.connect({ host, port });
    const settle = (answer: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(answer);
    };
    socket.once("connect", () => settle(true));
    socket.once("error", (error: NodeJS.ErrnoException) => settle(error.code !== "ECONNREFUSED"));
    socket.setTimeout(LISTENER_CHECK_TIMEOUT_MS, () => settle(true));
  });
  return { at: `${host}:${port}`, listens };
}

/** Whether this instance's gateway is there to be asked. */
export async function findGateway(config: PlayerOneConfig, deps: GatewayDeleteDeps = {}): Promise<GatewayPresence> {
  if (config.gateway?.mode === "remote") {
    return { is: "absent" };
  }
  const askGateway = deps.askGateway ?? askLocalGateway;
  let failure: unknown;
  try {
    await askGateway({ config, method: "health", timeoutMs: GATEWAY_PROBE_TIMEOUT_MS });
    return { is: "answering" };
  } catch (error) {
    failure = error;
  }
  const listener = await (deps.gatewayListener ?? findGatewayListener)(config);
  if (!listener.listens) {
    return { is: "absent" };
  }
  // The client's errors carry the connection details on further lines.
  const why = formatErrorMessage(failure).split("\n")[0]?.trim() || "no reason given";
  return { is: "not-answering", at: listener.at, why };
}

export type GatewayDeleteAnswer = {
  /** The steps of the delete the gateway could not finish, each with its reason. */
  notDone: string[];
  /** Whether the agent's files were moved into the trash. */
  trashed: boolean;
};

/** What `agent.delete` answered, as far as the command reads it; anything else in the answer is left. */
function readGatewayDeleteAnswer(answer: unknown): GatewayDeleteAnswer {
  const record = (value: unknown): Record<string, unknown> =>
    value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const steps = record(answer).steps;
  const read = (Array.isArray(steps) ? steps : []).flatMap((entry) => {
    const { step, ok, note } = record(entry);
    return typeof step === "string" ? [{ step, ok: ok === true, note: typeof note === "string" ? note : "" }] : [];
  });
  return {
    notDone: read.filter((step) => !step.ok).map((step) => (step.note ? `${step.step} (${step.note})` : step.step)),
    trashed: read.some((step) => step.step === "trash_data" && step.ok),
  };
}

/**
 * Ask the running gateway for the delete the web interface asks for
 * (`agent.delete`, the teardown): the registration prune, the one removal of
 * what is stored, the shares that name the id, its Memory Space
 * registrations, its sandbox user and the trash. The lesser `agents.delete`,
 * which this asked for at first, leaves the shares open: a public link then
 * points at whichever agent is created under the id next. Rejects when the
 * gateway refuses or does not answer in time.
 */
export async function deleteThroughGateway(
  config: PlayerOneConfig,
  agentId: string,
  deps: GatewayDeleteDeps = {},
): Promise<GatewayDeleteAnswer> {
  const askGateway = deps.askGateway ?? askLocalGateway;
  return readGatewayDeleteAnswer(
    await askGateway({ config, method: "agent.delete", params: { agentId }, timeoutMs: GATEWAY_DELETE_TIMEOUT_MS }),
  );
}

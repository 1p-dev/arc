/**
 * The chat settings gallery's stand-in for the permission levels (Chat settings › All chats › Security): the approvals
 * file (`exec.approvals.get`, `exec.approvals.set`, kept so a choice reads back) and a roster of five agents in place
 * of the shell gallery's two, each saying where it runs (`agents.list`, `agent.sandbox.list`): Mai on the site default,
 * Nova on its own Conservative, Rex on its own Everything with a program blocked, Scout sandboxed and Far shared from
 * another instance, so the default for all agents has an agent that follows it, two that keep their own and two to
 * leave out. Nothing here ships; it sits outside the app's entry graph.
 */
import type { GatewayClient } from "../src/gateway/client";
import type { ResponseFrame } from "../src/gateway/types";

const AGENTS = [
  { id: "main", name: "Mai", identity: { name: "Mai" }, executionKind: "embedded" },
  { id: "nova", name: "Nova", identity: { name: "Nova" }, executionKind: "embedded" },
  { id: "rex", name: "Rex", identity: { name: "Rex" }, executionKind: "embedded" },
  { id: "scout", name: "Scout", identity: { name: "Scout" }, executionKind: "embedded" },
  { id: "far", name: "Far", identity: { name: "Far" }, executionKind: "a2a" },
];

export function installPermissionsRuntime(gateway: GatewayClient): void {
  let file: Record<string, unknown> = {
    version: 1,
    defaults: { mode: "most-things" },
    agents: {
      nova: { mode: "conservative" },
      rex: { mode: "everything", allowlist: [{ pattern: "ssh", blocked: true }] },
    },
  };
  let writes = 1;
  const original = gateway.request.bind(gateway);
  const reply = (method: string, payload: unknown): ResponseFrame => ({ type: "res", id: method, ok: true, payload });
  const snapshot = () => ({ path: "/state/exec-approvals.json", exists: true, hash: `hash-${writes}`, file: structuredClone(file) });

  gateway.request = async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "agents.list") return reply(method, { agents: AGENTS, defaultId: "main" });
    if (method === "agent.sandbox.list") return reply(method, { sandboxed: ["scout"] });
    if (method === "exec.approvals.get") return reply(method, snapshot());
    if (method === "exec.approvals.set") {
      file = structuredClone(params.file as Record<string, unknown>);
      writes += 1;
      return reply(method, snapshot());
    }
    return original(method, params);
  };
}

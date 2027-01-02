/**
 * Whether a command's output is kept as it was written, or loses what only looks like a key.
 *
 * It is kept where its reader stays inside and every result is checked for exact stored values. A sandboxed agent, a
 * turn an outside person started, a chat others read, a door that checks no results, a chat nobody can place, and a command that starts
 * before the Vault has answered keep the guess.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { isInsideOrigin, type MessageOrigin } from "../../sessions/message-origin.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { readAgentJailStatus } from "../policy/local-resource-principal.js";
import type { AnyAgentTool } from "../tools/common.js";
import { insideSessionPassesOn } from "../tools/policy/inside-session.js";
import { hideLabelledValues } from "./mask.js";
import { vaultAnswered } from "./secrets.js";

const resultCheck = resolveGlobalSingleton(
  Symbol.for("player-one.toolResultCheck"),
  () => new AsyncLocalStorage<boolean>(),
);

/** Runs a tool call, noting whether its result is checked for stored values (`pi-tool-definition-adapter.ts`). */
export function withResultCheck<T>(checked: boolean, call: () => T): T {
  return resultCheck.run(checked, call);
}

/** Read inside the tool call that starts or reads. `origin` is that turn's; an unknown one counts as outside. */
export function keepsOutputAsWritten(sessionKey: string | undefined, origin: MessageOrigin | undefined): boolean {
  const agentId = parseAgentSessionKey(sessionKey)?.agentId;
  return (
    resultCheck.getStore() === true &&
    agentId !== undefined &&
    readAgentJailStatus(agentId, { sessionKey }) === "not_jailed" &&
    isInsideOrigin(origin) &&
    insideSessionPassesOn(sessionKey ?? "") &&
    vaultAnswered()
  );
}

/**
 * A reader of kept output. Labelled values are hidden as it reads, where the same rule says no for the turn that reads,
 * whoever started the command.
 */
export function hidingForOutsideReaders(
  tool: AnyAgentTool,
  sessionKey: string | undefined,
  readerOrigin: () => MessageOrigin | undefined,
): AnyAgentTool {
  return {
    ...tool,
    execute: async (...args) => {
      const result = await tool.execute(...args);
      return keepsOutputAsWritten(sessionKey, readerOrigin()) ? result : hideLabelledValues(result);
    },
  };
}

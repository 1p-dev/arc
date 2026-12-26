/**
 * `memory_spaces.set_title`: the one runtime method that renames a memory
 * space of any kind (Frank, 2026-11-20). The Memories page's rename on a
 * space's card calls it, and so does `memory_accounts` `update` with `title`,
 * over the loopback; the work is `memory-space-registry/space-title.ts`'s.
 *
 * `title` is the text to show, or null or "" to go back to the provider's
 * (the instance's own: its README's first heading, cleared to its slug).
 * The page listening for the space moves on the event its kind already has:
 * `memory_systems.updated` for the instance's own, `context_connections.updated`
 * for a space connected from an account.
 */

import { emitContextConnectionsUpdated, emitMemorySystemsUpdated } from "../../infra/domain-events/publishers.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { MemorySpaceRefusal } from "../../memory-space-registry/refusal.js";
import { setMemorySpaceTitle } from "../../memory-space-registry/space-title.js";
import { isInternalLoopbackToolCaller, isOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers } from "./types.js";

const log = createSubsystemLogger("memory-space-title");

/** Who the space's changelog line names: the operator, or the agent id a tool sends, in its shape only. */
function actorOf(isOperator: boolean, value: unknown): string {
  if (isOperator) {
    return "ui";
  }
  return typeof value === "string" && value !== "ui" && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(value) ? value : "agent";
}

export const memorySpaceTitleHandlers: GatewayRequestHandlers = {
  "memory_spaces.set_title": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalLoopbackToolCaller(client)) {
      respond(false, {
        error: "owner_only",
        message: "Only an owner connection or internal tool caller may rename a memory space.",
      });
      return;
    }
    const p = params ?? {};
    if (!("title" in p)) {
      respond(false, {
        error: "invalid_argument",
        message:
          'A rename needs title: the text to show, or "" or null to go back to the provider\'s title. Nothing was renamed.',
      });
      return;
    }
    try {
      const set = setMemorySpaceTitle({
        space: p.space,
        title: p.title,
        actor: actorOf(isOwnerOperatorCaller(client), p.actor),
      });
      if (set.space.kind === "instance") {
        emitMemorySystemsUpdated(set.space.slug, { action: "set_title" });
      } else {
        emitContextConnectionsUpdated([], { reason: "memory_space_title_set", memoryId: set.space.id });
      }
      respond(true, { ok: true, space: set.card, cleared: set.cleared });
    } catch (error) {
      if (error instanceof MemorySpaceRefusal) {
        respond(false, {
          error: error.code,
          message: error.message,
          ...(error.details ? { details: error.details } : {}),
        });
        return;
      }
      log.warn(`evt=memory_space_title_failed reason=${error instanceof Error ? error.name : "failed"}`);
      respond(false, {
        error: "memory_space_title_failed",
        message: `The memory space could not be renamed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  },
};

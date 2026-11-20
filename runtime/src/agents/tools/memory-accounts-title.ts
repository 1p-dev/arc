/**
 * `memory_accounts` renaming a memory space (Frank, 2026-11-20): `update` with
 * `title`, and `connect` with one, call `memory_spaces.set_title`, the method
 * the Memories page's rename on a space's card calls, so the agent and the
 * operator rename every kind of memory space the same way. The tool's other
 * checks (main and owner only, never a sandboxed agent) stand in front of it.
 */

import { type LoopbackGatewayClient, withLoopbackGateway } from "../../gateway/loopback/client.js";

/** A title is in the call when the field is there at all: null and "" go back to the provider's. */
export function namesTitle(params: Record<string, unknown>): boolean {
  return params.title !== undefined;
}

export type TitleAnswer =
  | { ok: true; space: Record<string, unknown>; cleared: boolean }
  | { ok: false; code: string; message: string };

/** Renames the space the call names, through the page's runtime method. */
export async function renameSpace(agentId: string, space: unknown, title: unknown): Promise<TitleAnswer> {
  try {
    const answer = await withLoopbackGateway((client: LoopbackGatewayClient) =>
      client.request<{ space: Record<string, unknown>; cleared: boolean }>("memory_spaces.set_title", {
        space,
        title,
        actor: agentId,
      }),
    );
    return { ok: true, space: answer.space, cleared: answer.cleared };
  } catch (error) {
    // The method's own refusal comes back with its code (the loopback keeps it as `gatewayCode`).
    const code = (error as { gatewayCode?: unknown } | null)?.gatewayCode;
    return {
      ok: false,
      code: typeof code === "string" && /^[a-z][a-z0-9_]{1,63}$/.test(code) ? code : "memory_accounts_failed",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/** What the tool says after a rename, in one line. */
export function renamedNote(answer: { space: Record<string, unknown>; cleared: boolean }): string {
  const title = JSON.stringify(typeof answer.space.title === "string" ? answer.space.title : "");
  if (!answer.cleared) {
    return `It is called ${title} here now; its description stays its provider's.`;
  }
  return answer.space.kind === "instance"
    ? `Its README's first heading is its slug again: ${title}.`
    : `It shows its provider's own title again: ${title}.`;
}

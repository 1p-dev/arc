import type { GatewayClient } from "@/gateway/client";

/**
 * The runtime's `memory_spaces.set_title`: the one rename for every kind of memory space, which the Memories page's
 * rename on a space's card and the `memory_accounts` tool's `update` with `title` both call. A title is shown here
 * instead of its provider's; null (or an empty title) goes back to the provider's, and for one of the instance's own
 * spaces, whose title is its README's first heading, to its slug. Descriptions stay the provider's.
 */

export type MemorySpaceTitleAnswer = {
  space: { id: string; kind: "instance" | "connected" | "repository"; title: string; providerTitle?: string };
  cleared: boolean;
};

export class MemorySpaceTitleError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "MemorySpaceTitleError";
  }
}

/** `space` is the registry id, or one of the instance's own spaces' slug. */
export async function setMemorySpaceTitle(
  gateway: GatewayClient,
  space: string,
  title: string | null,
): Promise<MemorySpaceTitleAnswer> {
  const response = await gateway.request("memory_spaces.set_title", { space, title });
  if (response.ok && response.payload !== undefined) return response.payload as MemorySpaceTitleAnswer;
  const payload = response.payload as { message?: unknown; error?: unknown } | undefined;
  throw new MemorySpaceTitleError(
    (typeof payload?.message === "string" ? payload.message : undefined) ??
      response.error?.message ??
      "The memory space could not be renamed.",
    typeof payload?.error === "string" ? payload.error : undefined,
  );
}

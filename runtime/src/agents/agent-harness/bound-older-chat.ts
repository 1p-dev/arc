/**
 * Keeps an older chat of a harness on its own sign-in (Antigravity CLI) to the account it runs on.
 *
 * A chat started before chats stored their place (`SessionEntry.sessionTarget`) still names, in its saved runtime
 * handle, the computer and sign-in home it last ran in. Those two decide which account pays, so when the agent's
 * settings name others the chat is refused, never moved. Chats that store their place are held to it by
 * `boundHarnessTargetConflict`. The refusal names no computer or home, since not only the operator may read it.
 */

import { decodeHarnessHandle } from "../../acp/harness-client/handle.js";
import { isMachineSignedInHarness } from "../../canon/harnesses/index.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { ResolvedHarnessBinding } from "./bound-target.js";

/** Why an older chat is not opened, with how to fix it; `undefined` when it may open or its handle names no computer. */
export function olderChatPlaceRefusal(params: {
  entry: SessionEntry | undefined;
  resolved: ResolvedHarnessBinding;
}): string | undefined {
  const { entry, resolved } = params;
  if (!entry?.acp?.runtimeSessionName || entry.sessionTarget !== undefined) {
    return undefined;
  }
  const handle = decodeHarnessHandle(entry.acp.runtimeSessionName);
  if (!handle?.computer || !isMachineSignedInHarness(handle.agent)) {
    return undefined;
  }
  const changed =
    handle.computer.nodeId !== resolved.machine?.nodeId
      ? "computer"
      : (handle.computer.home ?? null) !== (resolved.row.signInHome || null)
        ? "sign-in home"
        : undefined;
  return changed
    ? `This chat last ran in a different ${changed} than its agent uses now, and going on could charge another account, so it was not opened. Start a new chat, or set the agent's ${changed} back.`
    : undefined;
}

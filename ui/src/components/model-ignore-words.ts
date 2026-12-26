import type { RoutingUnavailableModel } from "@/gateway/routing";

/**
 * What a model's information says about the model being skipped, and the one thing to press. A person's ignore and a skip
 * of Arc's own are different facts: only the first is shown as ignored. A model that isn't in the catalogue is marked
 * again at the next message, so there is nothing to press for it.
 */

export type SkipReason = RoutingUnavailableModel["reason"] | undefined;

const STILL_USED =
  "It may still be used elsewhere, for example by coding apps, in scheduled jobs that name it, and in channel chats where it's already picked.";

export type SkipAction = { label: "Ignore" | "Unignore" | "Clear"; ignore: boolean; done: (name: string) => string };

export function skipState(reason: SkipReason): { text: string; action: SkipAction | null } {
  switch (reason) {
    case undefined:
      return {
        text: `If you ignore this model, Arc's own chats stop choosing it by themselves, and it can't be picked for them any more. ${STILL_USED}`,
        action: {
          label: "Ignore",
          ignore: true,
          done: (name) => `Arc's own chats won't choose ${name} by themselves any more, and it can't be picked for them.`,
        },
      };
    case "operator_ignored":
      return {
        text: `You're ignoring this model. Arc's own chats don't choose it by themselves, and it can't be picked for them. ${STILL_USED}`,
        action: { label: "Unignore", ignore: false, done: (name) => `You're no longer ignoring ${name}.` },
      };
    case "model_not_found":
      return {
        text: "Arc is skipping this model for now because its provider said it couldn't find it. Arc may try it again by itself.",
        action: { label: "Clear", ignore: false, done: (name) => `Arc no longer skips ${name}.` },
      };
    case "not_in_catalog":
      return { text: "Arc is skipping this model because it isn't in the model catalogue.", action: null };
  }
}

/**
 * What else stops when the model Search chats by meaning is built on is ignored, said before the press. `elsewhere`:
 * another model can serve, so a rebuild on it is a way on too.
 */
export function meaningIndexIgnoreNote(elsewhere: boolean): string {
  const until = elsewhere ? "you stop ignoring it or rebuild on another model" : "you stop ignoring it";
  return `Search chats by meaning is built on this model. If you ignore it, searching by meaning pauses until ${until}. Until then, chat searches use words only.`;
}

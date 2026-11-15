import { LabelledDivider } from "../LabelledDivider";

/**
 * The line between an All chats page's part for the chat's agent and the settings that reach every agent (Frank,
 * 2026-11-15: "instead of a switch on that modal, let's just put a dividing line --global settings--"), drawn as the
 * modal's labelled lines are (`LabelledDivider`).
 */
export function GlobalSettingsDivider({ label = "Global settings" }: { label?: string }) {
  return <LabelledDivider label={label} data-global-settings-divider />;
}

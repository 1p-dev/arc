import type { ActionProp, ComponentProps, UiEvent } from "./contract";

/*
 * What the components-b lane adds beside the renderer's contract.ts (seam S8):
 * the card state the host passes from the record, the canon's tone vocabulary,
 * a resolved check, and the helper that hands host props to a chrome child.
 * Prop names and enums follow runtime/src/canon/a2ui-chat-catalogue.mjs.
 */

export type { CaptureSecret, ComponentProps, Density, OpenLink, UiEvent } from "./contract";

/** The contract's event, under the name this lane's drafts used. */
export type ActionEvent = UiEvent;
/** The contract's action prop, under the name this lane's drafts used. */
export type ActionRef = ActionProp;

/** The props every card component receives from the host, without the component's own. */
export type HostProps = ComponentProps<object>;

/**
 * State a parent or a gallery passes beside the catalogue props: `busy` while
 * a press is in flight. The answered state is the host's (`answered` in
 * contract.ts). Never stored in a card spec; the validator never sees it.
 */
export type CardState = {
  busy?: boolean;
};

/** The canon's TONES. */
export type Tone = "neutral" | "brand" | "success" | "warning" | "danger" | "info";

/** A check the host has already resolved from the catalogue's `{ condition, message }`. */
export type ResolvedCheck = { ok: boolean; message: string };

/** Derive the host props for a chrome child (an answered tag, a button) from its parent's. */
export function childHost(props: HostProps, suffix: string): HostProps {
  return {
    id: `${props.id}-${suffix}`,
    onAction: props.onAction,
    readOnly: props.readOnly,
    density: props.density,
    live: props.live,
    answered: props.answered,
    sending: props.sending,
    captureSecret: props.captureSecret, // secret-scan-ok: the host service, not a value
    openLink: props.openLink,
  };
}

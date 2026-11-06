/**
 * The component contract (private-repo/1p/plans/ui-cards/details/build-seams.md S8).
 *
 * Every card component is a React component under `components/<Name>.tsx`,
 * default-exported under the catalogue's name, and receives `ComponentProps<P>`.
 * Bound values arrive already resolved (the host resolves `{ path }` bindings),
 * child references arrive rendered, an input receives `value` and
 * `onChange(value)` and never touches a data model, and an action prop arrives
 * as `{ event: { name, context } }`: the component calls `onAction(event)` when
 * pressed and the host resolves the context against the data model. No
 * component imports the engine, the gateway, the router or any store; this file
 * imports nothing but React's types.
 */
import type { ReactNode } from "react";

export type Density = "comfortable" | "compact";

/** What a press means: the event the card declared, as the agent will receive it. */
export type UiEvent = { name: string; context?: Record<string, unknown> };

/** An action prop on the wire: the event a press sends. */
export type ActionProp = { event: UiEvent };

/** The browser-side vault capture the host offers a secret field (slice 3 wires the real one). */
export type CaptureSecret = (input: { name: string; value: string; persist?: Record<string, unknown> }) => Promise<unknown>;

/** How a link opens: the host decides between the router, a new tab and a refusal. */
export type OpenLink = (href: string) => void;

export type ComponentProps<P> = P & {
  /** The component id from the card. For a DOM id use `useId()`: an item of a template child shares this with its siblings. */
  id: string;
  /** The rendered `children` of a container; a single child reference arrives rendered under its own prop name. */
  children?: ReactNode;
  onAction: (event: UiEvent) => void;
  /** Writes the `value` prop back through its binding. Absent when `value` is a literal or the card has none. */
  onChange?: (value: unknown) => void;
  /** The card is locked: answered, pending, or shown somewhere that may not answer. Inputs disable, presses do nothing. */
  readOnly: boolean;
  density: Density;
  /** The surface may still change under the person (a live chat), as opposed to a replay or an export. */
  live: boolean;
  /**
   * Set by the host once the card is answered or closed: the action that
   * settled it, or `true` when the transcript does not say which. Every
   * affordance leaves and that action's button shows Done
   * (private-repo/1p/plans/ui-cards/sections/06-look-and-motion.md, locking). Never an agent prop.
   */
  answered?: string | true;
  /** Set by the host while a press is on its way: the action being sent, whose button shows the spinner. Never an agent prop. */
  sending?: string;
  /**
   * Set by the host on an answered card this chat may change: withdraws the answer and opens the card again, as the
   * answered tag's round x does (DECISIONS 27). A deck's Start over uses it (DECISIONS 93), passing the value its own
   * field opens with, its marks cleared (`{}`), which the reopen writes into the stored card in the same move, so a reload
   * shows the new round (live check 2026-10-12, fault 1). Never an agent prop.
   */
  reopen?: (value?: unknown) => void;
  /** Host services, passed to every component and used by the few that need them (VaultField, Link). */
  captureSecret?: CaptureSecret;
  openLink?: OpenLink;
};

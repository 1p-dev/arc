/**
 * Types for the Player One app SDK (`sdk.js`, served into every app's frame as `__sdk.js`). It defines `window.PlayerOne`.
 * Kept by hand, short on purpose: `ui/src/components/apps/app-frame-protocol.sdk-parity.test.ts` runs the SDK against the
 * page's protocol and checks this file names every method and every field of the context.
 */

/** What an app is told about the page it is in: the same context Arc's own pages have. */
export interface ContextSnapshot {
  /** The project the person works in (or last selected concrete project when `allProjects` is true). */
  projectId: string;
  /** True when the shell's project picker is on All projects (host-set only; never set by an app). */
  allProjects: boolean;
  /** Display name of `projectId`, or null when `allProjects` is true or unknown. */
  projectName: string | null;
  /** The agent the page is on, or null. */
  agentId: string | null;
  /** The chat the page is on, as its session key, or null. */
  sessionKey: string | null;
  /** The signed-in person, or null until Arc has read them. */
  person: { id: string; name: string } | null;
  /** Arc's own look, also on `<html data-theme>`. */
  theme: "light" | "dark";
  /** The browser's language, such as "en-GB". */
  locale: string;
}

export type AppStatus = "connecting" | "connected" | "disconnected";

/** The gateway's answer, as the web UI's own client gives it. */
export interface AppResponse<T = unknown> {
  ok: boolean;
  payload?: T;
  error?: { code: string; message: string };
}

/** A place in Arc, `link` (outside https page in a new tab), `workspace` (`workspace://` file/folder in a tab), or `new-chat` (fresh chat with an agent, or `""` for the install's main agent). */
export type OpenKind = "chat" | "session" | "agent" | "job" | "link" | "workspace" | "inbox" | "new-chat";

/** Uploaded voice-note attachment returned by host-delegated `captureVoice`. */
export interface VoiceAttachmentRef {
  workspaceId: string;
  path: string;
  fileName: string;
  mimeType: string;
  size: number;
  origin?: "voice-recorder";
}

export interface NavigateTarget {
  entryId: string;
}

export interface AppGateway {
  readonly instanceId: string;
  readonly status: AppStatus;
  /** Arc's look as the page last said it, or null before it has. */
  readonly theme: "light" | "dark" | null;
  /** Ask the gateway. The page adds the project; the app never passes one, and one it passes is not the project. */
  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<AppResponse<T>>;
  /** Hear a gateway event. Returns an unsubscribe. */
  on(event: string, fn: (payload: unknown) => void): () => void;
  onStatus(fn: (status: AppStatus) => void): () => void;
  onTheme(fn: (mode: "light" | "dark") => void): () => void;
  /**
   * Ask the page to open a chat, session, agent or job, start a `new-chat` (empty `ref` for the install's main agent;
   * `prompt` and optional `skills` kick off the conversation), or open an outside https page (`link`, its address as
   * `ref`). An existing chat takes a `draft` for its composer, never sent. Opens only on the person's own click or key.
   * No answer.
   */
  open(kind: OpenKind, ref: string, options?: { draft?: string; prompt?: string; skills?: string[] }): void;
  /** Ask the page whether a `workspace://` ref is openable in this app's project (false until confirmed). */
  canOpen(kind: "workspace", ref: string): Promise<boolean>;
  openChat(sessionKey: string): void;
  /** Say what the app shows now, as a query its address would carry, kept by its place. */
  setView(query: string): void;
  /** From a side panel tab, move this app to a window of its own. */
  popout(): void;
  /**
   * Ask the host page to record a voice note or dictate on its own origin (the frame never gets the microphone).
   * Resolves to a workspace attachment ref, dictated text string, or null when cancelled.
   */
  captureVoice(options?: { mode?: "record" | "dictate" }): Promise<VoiceAttachmentRef | string | null>;
  /** Hear host-pushed entry navigation targets (`?entry=<id>` while the frame is already open). Returns an unsubscribe. */
  onNavigate(fn: (target: NavigateTarget) => void): () => void;
}

export interface PlayerOneSdk {
  readonly instanceId: string;
  /** Resolves to the app's gateway once the page has connected it. */
  connect(): Promise<AppGateway>;
  /** The page's context, or null before the page has sent it. A frozen copy. */
  context(): ContextSnapshot | null;
  /** Hear each change of the context (not the current one at subscribe). Returns an unsubscribe. */
  onContextChange(fn: (context: ContextSnapshot) => void): () => void;
  /** Hear the host tell this shared app frame which declared view to show. Returns an unsubscribe. */
  onShow(fn: (view: string) => void): () => void;
  /** Report a non-negative integer count for one of this app's declared views to the host tab row. */
  setCount(view: string, n: number): void;
}

declare global {
  interface Window {
    PlayerOne: PlayerOneSdk;
  }
}

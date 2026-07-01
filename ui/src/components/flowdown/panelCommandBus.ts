// ---------------------------------------------------------------------------
// panelCommandBus
// ---------------------------------------------------------------------------
//
// A tiny decoupled event bus for dispatching LLM-originated commands to the
// Flowdown pane. The plugin tool `panel_command` returns a payload via
// onToolComplete; ChatArtifactWorkspace calls dispatch() here; the FlowdownPane
// subscribes and executes the command on its canvas.
//
// This avoids threading a fresh React context through the whole layout host
// just for a handful of imperative signals. The bus is a plain EventTarget.

export type FlowdownCommand =
  | { type: "focus_step"; stepName: string }
  | { type: "zoom_fit" }
  | { type: "zoom_in" }
  | { type: "zoom_out" }
  | { type: "reset_view" }
  | { type: "clear_selection" };

/**
 * Forge commands -- LLM-originated steering of the read-only Forge catalogue
 * (browse/select only). Creation happens in chat via the `agent_forge` tool,
 * so there are no draft-editing verbs.
 */
export type ForgeCommand =
  | { type: "gallery_filter"; query?: string; domains?: string[]; templateIds?: string[] }
  | { type: "gallery_clear_filter" }
  | { type: "select_template"; templateId: string }
  | { type: "back_to_gallery" };

export type PanelCommand =
  | ({ kind: "flowdown" } & FlowdownCommand)
  | ({ kind: "forge" } & ForgeCommand)
  | { kind: "panel"; type: "close" };

type Listener = (command: PanelCommand) => void;

class PanelCommandBus {
  private listeners = new Set<Listener>();

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispatch(command: PanelCommand): void {
    for (const listener of this.listeners) {
      try {
        listener(command);
      } catch (err) {
        // Swallow listener errors - one bad consumer shouldn't break the bus
        console.error("[panelCommandBus] listener threw", err);
      }
    }
  }
}

export const panelCommandBus = new PanelCommandBus();

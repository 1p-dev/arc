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
 * Forge commands -- LLM-originated updates to the AgentDraft the operator
 * is designing in the Forge card. Most modify draft state directly; the
 * "suggest" variant surfaces a dimmed chip the operator can accept or
 * dismiss, "highlight" pulses a section to draw attention, and
 * "commit_request" prompts the operator to press Forge.
 */
export type ForgeCommand =
  | { type: "set_field"; field: string; value: unknown }
  | { type: "add_skill"; skill: string }
  | { type: "remove_skill"; skill: string }
  | { type: "suggest"; field: string; value: unknown }
  | { type: "highlight"; section: string }
  | { type: "commit_request"; reason?: string }
  | { type: "gallery_filter"; query?: string; domains?: string[]; templateIds?: string[] }
  | { type: "gallery_clear_filter" }
  | { type: "select_template"; templateId: string }
  | { type: "back_to_gallery" }
  | { type: "start_building" };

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

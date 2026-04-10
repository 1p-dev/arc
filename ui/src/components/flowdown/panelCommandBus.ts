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

export type PanelCommand =
  | ({ kind: "flowdown" } & FlowdownCommand)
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

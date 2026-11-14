import { useMemo } from "react";
import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import { AlsoUsedAutomatically } from "@/components/settings/AlsoUsedAutomatically";
import { AutoNoteField } from "@/components/settings/AutoNoteField";
import { AutoPickToggle } from "@/components/settings/AutoPickToggle";
import type { RoutingUnavailableModel } from "@/gateway/routing";
import { splitTrailingThinkingLevel } from "@/lib/chainEntry";
import { chatModelKey, type ChatModelRow, type ChatModelSwitch, type ChatSwitches } from "@/lib/chatModelSwitches";
import type { ModelChoice, ProviderMeta } from "@/monitors/hooks";

export interface AgentModelsDefaultProps {
  autoPick: boolean;
  onAutoPick: (on: boolean) => void;
  autoNote: string;
  onAutoNote: (note: string) => void;
  /** The default chain, `provider/model[level]` entries in order. */
  chain: string[];
  onChainChange: (chain: string[]) => void;
  connectedModels: ModelChoice[];
  connectedProviders?: ProviderMeta[];
  saving?: boolean;
  unavailableModels?: RoutingUnavailableModel[];
  switches: ChatSwitches;
  onSetSwitch: (modelKey: string, value: ChatModelSwitch) => Promise<boolean>;
}

/**
 * Agent Models' Default tab under its notices (the routing experience, section
 * 05; frame 6): Auto's toggle and its note, the default order on the routing
 * list with no line, and "Also used automatically" under it. A model is in one
 * place: in the order, or in its account's group below.
 */
export function AgentModelsDefault(props: AgentModelsDefaultProps) {
  const models = props.connectedModels as ChatModelRow[];
  // The order's models by their catalogue key, so the groups below leave them out.
  const orderKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const raw of props.chain) {
      const ref = splitTrailingThinkingLevel(raw).ref;
      const model = models.find((m) => chatModelKey(m) === ref || m.id === ref);
      keys.add(model ? chatModelKey(model) : ref);
    }
    return keys;
  }, [props.chain, models]);
  const ignored = useMemo(
    () => new Set((props.unavailableModels ?? []).filter((flag) => flag.reason === "operator_ignored").map((flag) => flag.modelKey)),
    [props.unavailableModels],
  );

  return (
    <div className="space-y-8">
      <AutoPickToggle on={props.autoPick} onChange={props.onAutoPick} disabled={props.saving}>
        {/* Never disabled while saving: the autosave lands mid-typing. */}
        <AutoNoteField note={props.autoNote} onChange={props.onAutoNote} />
      </AutoPickToggle>
      <ModelRoutingEditor
        label="Default order"
        subtitle="The first that can serve answers. The rest are for when it cannot."
        addLabel="Add a model"
        modelList={props.chain}
        onChange={props.onChainChange}
        connectedModels={props.connectedModels}
        connectedProviders={props.connectedProviders}
        saving={props.saving}
        unavailableModels={props.unavailableModels}
        // Every row of the default order is used automatically.
        chainKind="default"
        switches={props.switches}
        onSetSwitch={props.onSetSwitch}
      />
      <AlsoUsedAutomatically
        models={models}
        accounts={props.connectedProviders}
        defaultOrderKeys={orderKeys}
        switches={props.switches}
        ignored={ignored}
        onSetSwitch={props.onSetSwitch}
        disabled={props.saving}
      />
    </div>
  );
}

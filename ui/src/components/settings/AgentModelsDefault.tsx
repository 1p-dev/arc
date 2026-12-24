import { useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import { AgentsMayAskSwitch } from "@/components/settings/AgentsMayAskSwitch";
import {
  AlsoUsedAutomatically,
  type SetAccountChatOptions,
  type SetAccountChatResult,
} from "@/components/settings/AlsoUsedAutomatically";
import { AutoNoteField } from "@/components/settings/AutoNoteField";
import { AutoPickToggle } from "@/components/settings/AutoPickToggle";
import { ListScopeNote } from "@/components/settings/ListScopeNote";
import { useDragIntoOrder } from "@/components/settings/useDragIntoOrder";
import { useSwitchAsking } from "@/components/settings/useSwitchAsking";
import type { RoutingUnavailableModel } from "@/gateway/routing";
import { parseChainEntryRef, resolveChainEntryModel } from "@/lib/chainEntryDisplay";
import {
  chatModelKey,
  chatModelLevel,
  providerKeptOut,
  providerLocallyKeptOut,
  usedAutomatically,
  withProviderChat,
  type ChatModelRow,
  type ChatModelSwitch,
  type ChatSwitches,
} from "@/lib/chatModelSwitches";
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
  /** Write a provider's accounts' place for chat. */
  onSetAccountChat?: (
    provider: string,
    on: boolean,
    options?: SetAccountChatOptions,
  ) => Promise<SetAccountChatResult>;
  /** "Agents can ask to use models outside routing", as the runtime has it; undefined until read. */
  agentsMayAsk?: boolean;
  /** Writes it; throws with the runtime's words when refused. Absent: the switch is not drawn. */
  onAgentsMayAsk?: (on: boolean) => Promise<void>;
}

type Pointer = { x: number; y: number };

function inside(el: Element | null, pointer: Pointer): boolean {
  if (!el) return false;
  const box = el.getBoundingClientRect();
  return pointer.x >= box.left && pointer.x <= box.right && pointer.y >= box.top && pointer.y <= box.bottom;
}

/**
 * Agent Models' Default tab under its notices (the routing experience, section
 * 05; frame 6): Auto's toggle and its note, the default order on the routing
 * list with no line, "Also used automatically" under it, and the switch that
 * lets agents ask to use models outside routing. A model is in one
 * place: in the order, or in its account's group below. A model's grip below
 * drags it into the order at the place it is dropped, and a row of the order
 * dragged down onto the groups leaves the order, its switch as it was (Frank,
 * 2026-11-14).
 */
export function AgentModelsDefault(props: AgentModelsDefaultProps) {
  const models = props.connectedModels as ChatModelRow[];
  const orderRef = useRef<HTMLDivElement>(null);
  const groupsRef = useRef<HTMLElement>(null);
  const [dropOut, setDropOut] = useState(false);

  // An account's place the page has just written shows at once, until the accounts are read again.
  const [placed, setPlaced] = useState<{ accounts: ProviderMeta[] | undefined; on: Record<string, boolean> }>({
    accounts: props.connectedProviders,
    on: {},
  });
  if (placed.accounts !== props.connectedProviders) setPlaced({ accounts: props.connectedProviders, on: {} });
  const accounts = useMemo(
    () => Object.entries(placed.on).reduce((rows, [provider, on]) => withProviderChat(rows, provider, on), props.connectedProviders ?? []),
    [placed.on, props.connectedProviders],
  );

  // The order's models by their catalogue key, so the groups below leave them out.
  const orderKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const raw of props.chain) {
      const model = resolveChainEntryModel(raw, models);
      keys.add(model ? chatModelKey(model) : parseChainEntryRef(raw).modelRef);
    }
    return keys;
  }, [props.chain, models]);
  const ignored = useMemo(
    () => new Set((props.unavailableModels ?? []).filter((flag) => flag.reason === "operator_ignored").map((flag) => flag.modelKey)),
    [props.unavailableModels],
  );

  const asking = useSwitchAsking(props.onSetSwitch);

  // Into the order at `index`: a model Player One may not use by itself is switched on first, asking when it can bill.
  const addToOrder = (model: ChatModelRow, index: number) => {
    const key = chatModelKey(model);
    if (orderKeys.has(key)) return;
    const next = [...props.chain.slice(0, index), key, ...props.chain.slice(index)];
    const keptOut = providerKeptOut(model.provider, models, accounts);
    const locallyKeptOut = providerLocallyKeptOut(model.provider, accounts);
    const level = chatModelLevel(model, { keptOut, locallyKeptOut, switches: props.switches, ignored });
    if (level === "off" || usedAutomatically(level)) props.onChainChange(next);
    else asking.run(model, keptOut ? "always" : null, () => props.onChainChange(next));
  };

  const orderList = () => orderRef.current?.querySelector<HTMLElement>('[data-list="routable"]') ?? null;
  const dragIn = useDragIntoOrder(orderList, (key, index) => {
    const model = models.find((m) => chatModelKey(m) === key);
    if (model) addToOrder(model, index);
  });

  const setAccountChat = props.onSetAccountChat
    ? async (provider: string, on: boolean, options?: SetAccountChatOptions) => {
        const res = await props.onSetAccountChat!(provider, on, options);
        const ok = typeof res === "boolean" ? res : res.ok;
        if (ok) setPlaced((prev) => ({ ...prev, on: { ...prev.on, [provider]: on } }));
        return res;
      }
    : undefined;

  return (
    <div className="space-y-8">
      <AutoPickToggle on={props.autoPick} onChange={props.onAutoPick} disabled={props.saving}>
        {/* Never disabled while saving: the autosave lands mid-typing. */}
        <AutoNoteField note={props.autoNote} onChange={props.onAutoNote} />
      </AutoPickToggle>
      <div className="space-y-3">
        <ListScopeNote scope="default-order">
          A chat's own pick, an agent's own models and the rules in Advanced Routing all come before the default order.
        </ListScopeNote>
        <div ref={orderRef} className="relative">
          <ModelRoutingEditor
            label="Default order"
            subtitle="The first that can serve answers. The rest are for when it cannot."
            addLabel="Add a model"
            modelList={props.chain}
            onChange={props.onChainChange}
            connectedModels={props.connectedModels}
            connectedProviders={accounts}
            saving={props.saving}
            unavailableModels={props.unavailableModels}
            // Every row of the default order is used automatically.
            chainKind="default"
            switches={props.switches}
            onSetSwitch={props.onSetSwitch}
            onRowDragMove={(_entry, pointer) => setDropOut(pointer !== null && inside(groupsRef.current, pointer))}
            onRowDragRelease={(entry, pointer) => {
              if (!inside(groupsRef.current, pointer)) return false;
              const index = props.chain.indexOf(entry);
              props.onChainChange(props.chain.filter((_, j) => j !== index));
              return true;
            }}
          />
          <DropIndicator list={dragIn.drag && dragIn.drag.index !== null ? orderList() : null} index={dragIn.drag?.index ?? null} host={orderRef.current} />
        </div>
      </div>
      <AlsoUsedAutomatically
        ref={groupsRef}
        models={models}
        accounts={accounts}
        defaultOrderKeys={orderKeys}
        switches={props.switches}
        ignored={ignored}
        onSetSwitch={props.onSetSwitch}
        onSetAccountChat={setAccountChat}
        drag={dragIn}
        onAddToOrder={(model) => addToOrder(model, props.chain.length)}
        dropTarget={dropOut}
        disabled={props.saving || asking.writing}
      />
      {props.onAgentsMayAsk ? (
        <AgentsMayAskSwitch on={props.agentsMayAsk} onChange={props.onAgentsMayAsk} disabled={props.saving} />
      ) : null}
      {asking.dialog}
      {dragIn.drag
        ? createPortal(
            <div
              aria-hidden="true"
              data-drag-ghost
              style={{ left: dragIn.drag.x + 14, top: dragIn.drag.y - 18 }}
              className="pointer-events-none fixed z-50 rounded-xl bg-card px-3 py-2 text-sm font-medium text-foreground shadow-floating"
            >
              {dragIn.drag.name}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

/** Where a model dragged up would land in the order: a ring round the list and a line at the place. */
function DropIndicator({ list, index, host }: { list: HTMLElement | null; index: number | null; host: HTMLElement | null }) {
  if (!list || index === null || !host) return null;
  const origin = host.getBoundingClientRect();
  const zone = (list.querySelector("[data-reorder-zone]") ?? list).getBoundingClientRect();
  const rows = [...list.querySelectorAll<HTMLElement>("[data-routing-row]")].map((row) => row.getBoundingClientRect());
  const lineY = rows.length === 0 ? zone.top + zone.height / 2 : index < rows.length ? rows[index].top : rows[rows.length - 1].bottom;
  return (
    <>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute rounded-2xl ring-2 ring-primary/40"
        style={{ left: zone.left - origin.left, top: zone.top - origin.top, width: zone.width, height: zone.height }}
      />
      <span
        aria-hidden="true"
        data-drop-line
        className="pointer-events-none absolute z-20 h-0.5 rounded-full bg-primary"
        style={{ left: zone.left - origin.left + 12, width: zone.width - 24, top: lineY - origin.top - 1 }}
      />
    </>
  );
}

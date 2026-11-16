import { useId, useState } from "react";
import { Switch } from "@/components/ui/switch";

/**
 * "Agents can ask to use models outside routing" on Agent Models' Default tab,
 * under the default order and "Also used automatically" (Frank, 2026-11-14).
 * Off, an agent never uses a model outside routing: the operator's own pick
 * still runs. On, an agent may, when the operator's own message asks for it or
 * after they say yes on a card. Nothing bills by itself when it is turned on, so
 * there is no billing dialog; the line says what it can cost.
 *
 * The state is the runtime's (`routing.get`'s `agentsMayAskOutsideRouting`),
 * written with `routing.agentsMayAsk.set`, which only the operator's own
 * connection may turn on. A refused write shows the runtime's words and the
 * switch stays where the runtime has it.
 */
export function AgentsMayAskSwitch(props: {
  /** The runtime's answer; undefined until it is read. */
  on: boolean | undefined;
  /** Writes the switch; resolves when written, throws with the runtime's words when refused. */
  onChange: (on: boolean) => Promise<void>;
  disabled?: boolean;
}) {
  const [writing, setWriting] = useState<boolean | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const titleId = useId();
  const lineId = useId();
  const shown = writing ?? props.on ?? false;

  const change = async (next: boolean) => {
    setWriting(next);
    setRefusal(null);
    try {
      await props.onChange(next);
    } catch (err) {
      setRefusal(err instanceof Error ? err.message : String(err));
    } finally {
      setWriting(null);
    }
  };

  return (
    <section className="rounded-xl bg-card px-4 py-3 shadow-surface" data-agents-may-ask>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h3 id={titleId} className="text-sm font-semibold text-foreground">
            Agents can ask to use models outside routing
          </h3>
          <p id={lineId} className="mt-0.5 text-xs text-muted-foreground">
            When on, an agent may use a model outside routing if your own message asks for it, or after you say yes on
            a card. Those models bill per use.
          </p>
        </div>
        <Switch
          checked={shown}
          disabled={props.disabled || props.on === undefined || writing !== null}
          onCheckedChange={(next) => void change(next)}
          aria-labelledby={titleId}
          aria-describedby={lineId}
          className="relative mt-0.5 before:absolute before:-inset-x-1 before:-inset-y-2.5 before:content-['']"
        />
      </div>
      {refusal ? (
        <p role="alert" className="mt-2 text-xs text-destructive" data-agents-may-ask-refusal>
          {refusal}
        </p>
      ) : null}
    </section>
  );
}

import { useContext, useEffect, useId, useMemo, useState } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { ModelPickerModal } from "@/components/ModelPickerModal";
import { SectionCount, SectionHeader } from "@/components/SectionHeader";
import { ApplyDiscardBar } from "@/components/settings/ApplyDiscardBar";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { GatewayContext } from "@/gateway/store";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { harnessSettingsDraft, harnessSettingsPatch } from "@/lib/harness-agent-features";
import { effortLabel, effortLevelsFor } from "@/lib/harness-effort";
import { harnessChangeTightens, HARNESS_RESTART_NOTE } from "@/lib/harness-tightens";
import type { AgentHarness } from "@/lib/harness-agents";
import { harnessModelLabel } from "@/lib/harness-model-label";
import { modelChoiceOf, offeredRefs } from "@/lib/harness-model-choices";
import { UNAVAILABLE_CONFIG_ROW_CLASSES } from "@/lib/modelAvailability";
import { useConnectedModels } from "@/monitors/hooks";
import { agentsMonitor } from "@/monitors/instances";
import { HarnessAgentPoolRow } from "./HarnessAgentPoolRow";
import { HarnessProfileRow } from "./HarnessProfileRow";
import { useHarnessChoices } from "./use-harness-choices";

type ModelDraft = Pick<AgentHarness, "model" | "models"> & {
  effort: string | null;
  routingProfile: string | null;
};

/** The select's value for no default effort, since an empty value is not one a select takes. */
const AUTOMATIC_EFFORT = "__automatic__";

/** One setting: its label above its control on a phone, beside it from `sm` up. */
const ROW = "grid gap-1.5 sm:grid-cols-[10rem_minmax(0,1fr)] sm:gap-x-6";

const draftOf = (harness: AgentHarness): ModelDraft => ({
  model: harness.model,
  models: [...harness.models],
  effort: harness.effort ?? null,
  routingProfile: harness.routingProfile ?? null,
});

/**
 * Settings > Model on a harness agent's page: its routing profile, the default
 * model (empty is Automatic) and the models its chats may use. Its sessions
 * run through Arc's endpoint, on the accounts of its harness's own list
 * (Admin › Harnesses), except on a harness with its own sign-in (`ownSignIn`, Antigravity CLI), which runs on the
 * sign-in made on its computer and so has no routing profile. The models are the ones Arc offers it
 * (`agent.harness.get`'s `choices.models`, from the function the chat's own
 * model picker reads), so the pickers here and the one in a chat list the same
 * models. A change is held
 * as a draft and shown with Apply and Discard; Apply sends only what changed
 * through `agent.harness.set`, the check the `harness_agent_update` tool shares
 * (`ui-agents` skill), and a refusal is said in the runtime's words with the
 * draft kept.
 */
export function HarnessModelSection({ agentId, harness }: { agentId: string; harness: AgentHarness }) {
  const gw = useContext(GatewayContext);
  const { models: catalogue, providers } = useConnectedModels();
  const { choices, loading } = useHarnessChoices(agentId, harness);
  const showSkeleton = useDelayedTrue(loading && !choices, LOADER_DELAY_MS);
  const [draft, setDraft] = useState<ModelDraft>(() => draftOf(harness));
  const [picker, setPicker] = useState<"default" | "add" | null>(null);
  const [saving, setSaving] = useState(false);
  const ids = useId();

  // What is saved moved (a save landed, or another page changed it): the draft starts again from it.
  const savedKey = JSON.stringify(draftOf(harness));
  useEffect(() => setDraft(JSON.parse(savedKey) as ModelDraft), [savedKey]);

  const offered = useMemo(() => offeredRefs(choices), [choices]);
  const known = choices !== null;
  const label = (ref: string) => harnessModelLabel(ref, catalogue);
  const notOffered = (ref: string) => known && !offered.includes(ref);

  const patch = harnessSettingsPatch(harness, { ...harnessSettingsDraft(harness), ...draft });
  const after = { ...harness, ...draft };
  const restarts = patch !== null && harnessChangeTightens(harness, after);
  const automatic = choices?.models.automatic;
  // The levels the default effort may be, for the model the default names, or Automatic's: none known means the
  // harness takes no effort here and the page shows no control (`lib/harness-effort.ts`).
  const effortLevels = effortLevelsFor(choices?.models, draft.model);

  const apply = async () => {
    if (!gw || !patch) return;
    setSaving(true);
    try {
      const res = await gw.request("agent.harness.set", { agentId, harness: patch });
      if (!res.ok) {
        const refusal = (res.payload as { message?: string } | undefined)?.message ?? res.error?.message;
        throw new Error(refusal ?? "The settings were not saved.");
      }
      agentsMonitor.refresh();
      toast.success("Model settings saved");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const unchosen = offered.filter((ref) => !draft.models.includes(ref));

  return (
    <section
      aria-labelledby="agent-harness-model-heading"
      data-agent-harness={harness.id}
      data-harness-part="model"
      className="space-y-5"
    >
      <SectionHeader
        headingId="agent-harness-model-heading"
        title="Model"
        // Models chosen, or, with none chosen (which means any), how many Arc offers: never "0 models it may use".
        count={
          draft.models.length > 0 ? (
            <SectionCount value={draft.models.length} label={draft.models.length === 1 ? "model it may use" : "models it may use"} />
          ) : known ? (
            <SectionCount value={offered.length} label={offered.length === 1 ? "model offered" : "models offered"} />
          ) : undefined
        }
        description="What its chats run on. A chat can switch to any of the models it may use from its model picker."
      />

      <div className="max-w-3xl space-y-5">
        {harness.ownSignIn ? (
          // Its models come from its own sign-in, never through Arc, so no profile is listed for it to show or choose.
          <div className={ROW} data-harness-routing-profile="own-sign-in">
            <span className="text-sm font-medium text-foreground">Routing profile</span>
            <p className="text-sm text-muted-foreground">
              None: {harness.displayName} runs on the sign-in made on {harness.machine ?? "its computer"}, so Arc routes
              none of its models.
            </p>
          </div>
        ) : (
          <HarnessProfileRow
            harness={harness}
            value={draft.routingProfile}
            choices={choices}
            disabled={saving}
            onChange={(routingProfile) => setDraft((current) => ({ ...current, routingProfile }))}
            modelLabel={label}
          />
        )}

        <HarnessAgentPoolRow agentId={agentId} harness={harness} />

        <div className={ROW}>
          <span className="text-sm font-medium text-foreground">Default model</span>
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 max-w-full justify-start text-xs"
                aria-label={`Default model: ${draft.model ? label(draft.model) : "Automatic"}. Change`}
                aria-haspopup="dialog"
                disabled={!known || saving}
                onClick={() => setPicker("default")}
              >
                <span className="truncate">{draft.model ? label(draft.model) : "Automatic"}</span>
              </Button>
              {draft.model === null && automatic && draft.routingProfile === (harness.routingProfile ?? null) ? (
                <span className="text-sm text-muted-foreground">Automatic now means {label(automatic)}</span>
              ) : null}
            </div>
            {draft.model && notOffered(draft.model) ? (
              <p className="text-sm text-muted-foreground" data-not-offered="default">
                Arc does not offer {label(draft.model)} to {harness.displayName}. Choose another model, or Automatic.
              </p>
            ) : null}
          </div>
        </div>

        {effortLevels && effortLevels.length > 0 ? (
          <div className={ROW} data-harness-effort="true">
            <span id={`${ids}-effort-label`} className="text-sm font-medium text-foreground">Default effort</span>
            <div className="space-y-1.5">
              <Select
                value={draft.effort ?? AUTOMATIC_EFFORT}
                onValueChange={(value) => setDraft((current) => ({ ...current, effort: value === AUTOMATIC_EFFORT ? null : value }))}
                disabled={saving}
              >
                <SelectTrigger className="h-8 w-full max-w-[12rem] text-xs" aria-labelledby={`${ids}-effort-label`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={AUTOMATIC_EFFORT}>Automatic</SelectItem>
                  {/* A level the harness no longer takes for this model stays shown, so the draft says what it holds. */}
                  {draft.effort !== null && !effortLevels.includes(draft.effort) ? (
                    <SelectItem value={draft.effort} disabled>
                      {effortLabel(draft.effort)} (not offered here)
                    </SelectItem>
                  ) : null}
                  {effortLevels.map((level) => (
                    <SelectItem key={level} value={level}>
                      {effortLabel(level)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-sm text-muted-foreground">
                Chats start on it where their model takes it. Automatic leaves it to {harness.displayName}.
              </p>
            </div>
          </div>
        ) : draft.effort !== null && known ? (
          <div className={ROW} data-harness-effort="stale">
            <span className="text-sm font-medium text-foreground">Default effort</span>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <p className="text-sm text-muted-foreground">
                {effortLabel(draft.effort)} is saved, but {draft.model ? label(draft.model) : "Automatic"} takes no effort setting
                here, so chats use {harness.displayName}&apos;s own.
              </p>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 text-xs"
                disabled={saving}
                onClick={() => setDraft((current) => ({ ...current, effort: null }))}
              >
                Clear
              </Button>
            </div>
          </div>
        ) : null}

        <div className={ROW}>
          <span className="text-sm font-medium text-foreground">Models its chats may use</span>
          <div className="space-y-2">
            {draft.models.length > 0 ? (
              <ul className="divide-y divide-border rounded-xl bg-card shadow-surface" aria-label="Models its chats may use">
                {draft.models.map((ref) => (
                  <li
                    key={ref}
                    className={`flex items-center gap-3 px-3 py-2 text-sm ${notOffered(ref) ? UNAVAILABLE_CONFIG_ROW_CLASSES : ""}`}
                    data-not-offered={notOffered(ref) ? "true" : undefined}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{label(ref)}</span>
                      {notOffered(ref) ? (
                        <span className="block text-xs">Arc does not offer it to {harness.displayName}.</span>
                      ) : null}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 text-xs"
                      aria-label={`Remove ${label(ref)}`}
                      disabled={saving}
                      onClick={() =>
                        setDraft((current) => ({ ...current, models: current.models.filter((item) => item !== ref) }))
                      }
                    >
                      Remove
                    </Button>
                  </li>
                ))}
              </ul>
            ) : showSkeleton ? (
              <Skeleton className="h-9 w-full rounded-xl" />
            ) : (
              <p className="text-sm text-muted-foreground" data-any-model="true">
                {known
                  ? `Any model Arc offers it: ${offered.length} ${offered.length === 1 ? "model" : "models"}.`
                  : "Any model Arc offers it."}
              </p>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 gap-1.5 text-xs"
              disabled={!known || saving || unchosen.length === 0}
              onClick={() => setPicker("add")}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Add model
            </Button>
          </div>
        </div>
      </div>

      {!loading && !known ? (
        <p className="text-sm text-muted-foreground" role="status">
          The models Arc offers it could not be read, so none can be chosen now.
        </p>
      ) : null}

      {patch ? (
        <ApplyDiscardBar
          onApply={() => void apply()}
          onDiscard={() => setDraft(draftOf(harness))}
          saving={saving}
          note={restarts ? HARNESS_RESTART_NOTE : undefined}
        />
      ) : null}

      {picker === "default" ? (
        <ModelPickerModal
          models={offered.map((ref) => modelChoiceOf(ref, catalogue))}
          connectedProviders={providers}
          currentModel={draft.model ?? undefined}
          onSelect={(model) => {
            setDraft((current) => ({ ...current, model }));
            setPicker(null);
          }}
          onClear={() => {
            setDraft((current) => ({ ...current, model: null }));
            setPicker(null);
          }}
          onClose={() => setPicker(null)}
        />
      ) : null}
      {picker === "add" ? (
        <ModelPickerModal
          models={unchosen.map((ref) => modelChoiceOf(ref, catalogue))}
          connectedProviders={providers}
          onSelect={(model) => {
            setDraft((current) => ({ ...current, models: [...current.models, model] }));
            setPicker(null);
          }}
          onClose={() => setPicker(null)}
        />
      ) : null}
    </section>
  );
}

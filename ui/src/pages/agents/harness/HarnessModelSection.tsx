import { useContext, useEffect, useId, useMemo, useState } from "react";
import { Plus } from "lucide-react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { ModelPickerModal } from "@/components/ModelPickerModal";
import { SectionCount, SectionHeader } from "@/components/SectionHeader";
import { SegmentedFilter } from "@/components/SegmentedFilter";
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
import { HarnessProfileRow } from "./HarnessProfileRow";
import { useHarnessChoices } from "./use-harness-choices";

type ModelDraft = Pick<AgentHarness, "account" | "model" | "models"> & {
  effort: string | null;
  routingProfile: string | null;
};

/** The select's value for no default effort, since an empty value is not one a select takes. */
const AUTOMATIC_EFFORT = "__automatic__";

/** One setting: its label above its control on a phone, beside it from `sm` up. */
const ROW = "grid gap-1.5 sm:grid-cols-[10rem_minmax(0,1fr)] sm:gap-x-6";

const draftOf = (harness: AgentHarness): ModelDraft => ({
  account: harness.account,
  model: harness.model,
  models: [...harness.models],
  effort: harness.effort ?? null,
  routingProfile: harness.routingProfile ?? null,
});

/**
 * Settings > Model on a harness agent's page: the account its sessions draw on,
 * the default model (empty is Automatic) and the models its chats may use. The
 * models are the ones the chosen account offers it (`agent.harness.get`'s
 * `choices.models`, from the function the chat's own model picker reads), so
 * the pickers here and the one in a chat list the same models. A change is held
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
  const accountHint = `${ids}-account`;

  // What is saved moved (a save landed, or another page changed it): the draft starts again from it.
  const savedKey = JSON.stringify(draftOf(harness));
  useEffect(() => setDraft(JSON.parse(savedKey) as ModelDraft), [savedKey]);

  // A harness with one way to run has no choice to offer: one Arc's endpoint does not serve runs on its own sign-in
  // alone, and one with no sign-in of its own (GitHub Copilot CLI, Gemini CLI) on Arc's accounts alone, whatever an
  // older row says.
  const accounts = choices?.accounts?.[harness.id];
  const ownSignInOnly = accounts !== undefined && !accounts.includes("arc");
  const arcOnly = accounts !== undefined && !accounts.includes("own");
  const account = arcOnly ? "arc" : draft.account;
  const offered = useMemo(() => offeredRefs(account, choices), [account, choices]);
  const known = choices !== null;
  const label = (ref: string) => harnessModelLabel(ref, catalogue);
  const notOffered = (ref: string) => known && !offered.includes(ref);

  const patch = harnessSettingsPatch(harness, { ...harnessSettingsDraft(harness), ...draft });
  const after = { ...harness, ...draft };
  const restarts = patch !== null && harnessChangeTightens(harness, after);
  const automatic = choices?.models.automatic;
  // The levels the default effort may be, for the model the default names, or Automatic's: none known means the
  // harness takes no effort here and the page shows no control (`lib/harness-effort.ts`).
  const effortLevels = effortLevelsFor(choices?.models, account, draft.model);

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
        // Models chosen, or, with none chosen (which means any), how many the account offers: never "0 models it may use".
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
        <div className={ROW}>
          <span className="text-sm font-medium text-foreground">Account</span>
          <div className="space-y-1.5">
            {ownSignInOnly || arcOnly ? null : (
              <SegmentedFilter
                label="Account"
                value={draft.account}
                onChange={(account) => setDraft((current) => ({ ...current, account }))}
                describedBy={accountHint}
                options={[
                  { value: "arc", label: "Arc's accounts" },
                  { value: "own", label: "Its own sign-in" },
                ]}
              />
            )}
            <p id={accountHint} className="text-sm text-muted-foreground">
              {ownSignInOnly
                ? `Its own sign-in: Arc's accounts cannot serve ${harness.displayName}, so its sessions always use its own.`
                : arcOnly
                  ? `Arc's accounts: ${harness.displayName} has no sign-in of its own here, so its sessions always go through the accounts in its list, or fail saying why. `
                  : draft.account === "arc"
                  ? `Its sessions go through Arc's own ${harness.displayName} accounts, or fail saying why. `
                  : `Its sessions use ${harness.displayName}'s own sign-in, even when Arc holds an account for it. `}
              {ownSignInOnly ? null : (
                <Link to="/admin/harnesses" className="underline underline-offset-2 hover:text-foreground">
                  Manage accounts
                </Link>
              )}
            </p>
          </div>
        </div>

        <HarnessProfileRow
          harness={harness}
          value={draft.routingProfile}
          choices={choices}
          disabled={saving}
          onChange={(routingProfile) => setDraft((current) => ({ ...current, routingProfile }))}
          modelLabel={label}
        />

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
              {draft.model === null && automatic && draft.account === harness.account ? (
                <span className="text-sm text-muted-foreground">Automatic now means {label(automatic)}</span>
              ) : null}
            </div>
            {draft.model && notOffered(draft.model) ? (
              <p className="text-sm text-muted-foreground" data-not-offered="default">
                {account === "arc" ? "Arc's accounts do" : "Its own sign-in does"} not offer {label(draft.model)}.
                Choose another model, or Automatic.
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
                        <span className="block text-xs">
                          {account === "arc" ? "Arc's accounts do" : "Its own sign-in does"} not offer it.
                        </span>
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
                  ? `Any model its account offers: ${offered.length} ${offered.length === 1 ? "model" : "models"}.`
                  : "Any model its account offers."}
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
          The models its account offers could not be read, so none can be chosen now.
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

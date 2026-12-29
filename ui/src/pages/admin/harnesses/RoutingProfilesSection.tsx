import { useState } from "react";
import { Link } from "react-router-dom";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import { SECTION_LIST_CLASS, SectionCount, SectionHeader } from "@/components/SectionHeader";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { ADMIN_ACTION_BUTTON_CLASS } from "@/components/settings/AdminSettingRow";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useGateway } from "@/gateway/hooks";
import {
  profileIdFromName,
  removeRoutingProfile,
  type RoutingProfile,
  type RoutingProfileOnLimit,
  saveRoutingProfile,
  useRoutingProfiles,
} from "@/gateway/routingProfiles";
import { harnessModelLabel } from "@/lib/harness-model-label";
import { profileModelsLine, profileUsesLine } from "@/lib/routing-profiles";
import { useConnectedModels } from "@/monitors/hooks";
import { harnessPath, ON_LIMIT_OPTIONS } from "./model";

type Draft = { id: string; label: string; models: string[]; onLimit: RoutingProfileOnLimit; isNew: boolean };

/**
 * Admin › Harnesses › Profiles: every routing profile (runtime `agents/routing/profiles.ts`), a named list of models a
 * harness agent runs on, first first, with what it does at a limit. A built-in one is a harness's own rule: its row says
 * what it runs on and opens that harness's tab, where its Model and At a limit sections edit it. A custom one is edited
 * here with the model editor the harness tabs use, named, and deleted when no one uses it. Every write is a
 * `routing.profiles.*` call, the one the routing tool makes too. A profile never adds an account: a harness reaches only
 * the accounts in its own list.
 */
export function RoutingProfilesSection() {
  const gw = useGateway();
  const { profiles, error, reload } = useRoutingProfiles();
  const { models: catalogue, providers } = useConnectedModels();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [newName, setNewName] = useState("");
  const [saving, setSaving] = useState(false);
  const label = (ref: string) => harnessModelLabel(ref, catalogue);
  const builtIn = (profiles ?? []).filter((profile) => profile.harness);
  const custom = (profiles ?? []).filter((profile) => !profile.harness);

  const run = async (work: () => Promise<unknown>, done: string) => {
    setSaving(true);
    try {
      await work();
      await reload();
      toast.success(done);
      return true;
    } catch (failure) {
      toast.error(failure instanceof Error ? failure.message : String(failure));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const startNew = () => {
    const name = newName.trim();
    const id = profileIdFromName(name);
    if (!id) {
      toast.error("Give the profile a name with a letter or a digit in it.");
      return;
    }
    if ((profiles ?? []).some((profile) => profile.id === id)) {
      toast.error(`There is a profile called ${id} already.`);
      return;
    }
    setDraft({ id, label: name, models: [], onLimit: "fallover", isNew: true });
    setNewName("");
  };

  const save = async (current: Draft) => {
    if (current.models.length === 0) {
      toast.error("A profile needs at least one model.");
      return;
    }
    const saved = await run(
      () =>
        saveRoutingProfile(gw, { id: current.id, label: current.label.trim() || current.id, models: current.models, onLimit: current.onLimit }),
      `${current.label || current.id} saved`,
    );
    if (saved) setDraft(null);
  };

  if (profiles === null) {
    return error ? (
      <p role="alert" className="text-sm text-destructive">
        The routing profiles could not be read: {error}
      </p>
    ) : (
      <Skeleton className="h-40 w-full rounded-xl" />
    );
  }

  return (
    <div className="space-y-10">
      <section aria-labelledby="profiles-builtin-heading" className="space-y-4" data-routing-profiles="built-in">
        <SectionHeader
          headingId="profiles-builtin-heading"
          title="Each harness's own"
          count={<SectionCount value={builtIn.length} label={builtIn.length === 1 ? "profile" : "profiles"} />}
          description="What each harness runs on unless an agent names another profile. Edit one on its harness's tab."
        />
        <ul className={SECTION_LIST_CLASS}>
          {builtIn.map((profile) => (
            <li key={profile.id} className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-3 sm:px-5" data-profile={profile.id}>
              <div className="min-w-0 flex-1 basis-60">
                <p className="text-sm font-medium text-foreground">{profile.label}</p>
                <p className="text-sm text-muted-foreground">
                  {profile.ruleUse
                    ? "Picks its models in its own way, set in Advanced Routing."
                    : `${profileModelsLine(profile.models, label)}${profile.followsCatalogue ? " Arc's choice, which follows its catalogue." : ""}`}
                  {usesSuffix(profile)}
                </p>
              </div>
              <Button asChild variant="outline" size="sm" className={ADMIN_ACTION_BUTTON_CLASS}>
                <Link to={harnessPath(profile.harness ?? "")}>Edit on its tab</Link>
              </Button>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="profiles-custom-heading" className="space-y-4" data-routing-profiles="custom">
        <SectionHeader
          headingId="profiles-custom-heading"
          title="Your profiles"
          count={<SectionCount value={custom.length} label={custom.length === 1 ? "profile" : "profiles"} />}
          description="Any models your accounts serve, from any provider, in the order a harness tries them. Give an agent one on its page."
        />
        <div className="flex flex-wrap items-center gap-2">
          <Input
            value={newName}
            onChange={(event) => setNewName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") startNew();
            }}
            placeholder="New profile's name"
            aria-label="New profile's name"
            maxLength={60}
            className="h-8 max-w-xs text-sm"
            disabled={saving || draft !== null}
          />
          <Button type="button" size="sm" variant="outline" className="h-8 gap-1.5 text-xs" onClick={startNew} disabled={saving || draft !== null || !newName.trim()}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            New profile
          </Button>
        </div>
        {draft?.isNew ? <ProfileEditor draft={draft} setDraft={setDraft} save={save} saving={saving} catalogue={catalogue} providers={providers} /> : null}
        {custom.length === 0 && !draft?.isNew ? (
          <p className="text-sm text-muted-foreground">No profiles of your own yet.</p>
        ) : (
          <ul className="space-y-3">
            {custom.map((profile) => {
              const uses = profileUsesLine(profile.usedBy);
              const editing = draft && !draft.isNew && draft.id === profile.id;
              return (
                <li key={profile.id} data-profile={profile.id}>
                  {editing ? (
                    <ProfileEditor draft={draft} setDraft={setDraft} save={save} saving={saving} catalogue={catalogue} providers={providers} />
                  ) : (
                    <div className={`${SECTION_LIST_CLASS} flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-3 sm:px-5`}>
                      <div className="min-w-0 flex-1 basis-60">
                        <p className="text-sm font-medium text-foreground">{profile.label}</p>
                        <p className="text-sm text-muted-foreground">
                          {profileModelsLine(profile.models, label)} {profile.onLimit === "wait" ? "Waits at a limit." : "Switches account at a limit."}
                          {uses ? ` ${uses}.` : ""}
                        </p>
                      </div>
                      <div className="flex gap-2">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className={ADMIN_ACTION_BUTTON_CLASS}
                          disabled={saving || draft !== null}
                          onClick={() => setDraft({ id: profile.id, label: profile.label, models: [...profile.models], onLimit: profile.onLimit, isNew: false })}
                        >
                          Edit
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className={ADMIN_ACTION_BUTTON_CLASS}
                          disabled={saving || uses !== null}
                          title={uses ? `${uses}: point them at another profile first.` : undefined}
                          aria-label={`Delete ${profile.label}`}
                          onClick={() => void run(() => removeRoutingProfile(gw, profile.id), `${profile.label} deleted`)}
                        >
                          Delete
                        </Button>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}

function usesSuffix(profile: RoutingProfile): string {
  const uses = profileUsesLine(profile.usedBy);
  return uses ? ` ${uses}.` : "";
}

/** The model list inside the profile's card: its lines reach the card's edges, over the card's own `p-4`. */
const PROFILE_LIST_CLASS = "-mx-4 [&_[role=list]]:px-1";

/** One custom profile being made or changed: its name, its models in order, and its option at a limit. */
function ProfileEditor({
  draft,
  setDraft,
  save,
  saving,
  catalogue,
  providers,
}: {
  draft: Draft;
  setDraft: (next: Draft | null) => void;
  save: (draft: Draft) => Promise<void>;
  saving: boolean;
  catalogue: ReturnType<typeof useConnectedModels>["models"];
  providers: ReturnType<typeof useConnectedModels>["providers"];
}) {
  return (
    <div className="space-y-4 rounded-xl bg-card p-4 shadow-surface" data-profile-editor={draft.id}>
      <div className="flex flex-wrap items-center gap-3">
        <Input
          value={draft.label}
          onChange={(event) => setDraft({ ...draft, label: event.target.value })}
          aria-label="Profile's name"
          maxLength={60}
          className="h-8 max-w-xs text-sm"
        />
        <span className="text-xs text-muted-foreground">Its id: {draft.id}</span>
      </div>
      <ModelRoutingEditor
        modelList={draft.models}
        onChange={(models) => setDraft({ ...draft, models })}
        connectedModels={catalogue}
        connectedProviders={providers}
        saving={saving}
        chainKind="rule"
        showNoFailoverNotice={false}
        flushListClassName={PROFILE_LIST_CLASS}
        addLabel="Add a model"
        header={({ addModel }) => (
          <SectionHeader headingId={`profile-${draft.id}-models`} title="Models" description="The first is what a harness starts on; it moves down the list when no account can serve one." actions={addModel} />
        )}
      />
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-sm text-foreground">When an account reaches its limit</span>
        <SegmentedFilter<RoutingProfileOnLimit>
          label="When an account reaches its limit"
          value={draft.onLimit}
          options={ON_LIMIT_OPTIONS}
          onChange={(onLimit) => setDraft({ ...draft, onLimit })}
        />
      </div>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={() => setDraft(null)} disabled={saving}>
          Discard
        </Button>
        <Button type="button" size="sm" onClick={() => void save(draft)} disabled={saving || draft.models.length === 0}>
          Save
        </Button>
      </div>
    </div>
  );
}

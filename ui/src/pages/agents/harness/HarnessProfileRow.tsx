import { useId } from "react";
import { Link } from "react-router-dom";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { HarnessSettingChoices } from "@/lib/harness-agent-features";
import type { AgentHarness } from "@/lib/harness-agents";
import { profileModelsLine, profileOptionLabel } from "@/lib/routing-profiles";

/** One setting: its label above its control on a phone, beside it from `sm` up (as the Model section's rows). */
const ROW = "grid gap-1.5 sm:grid-cols-[10rem_minmax(0,1fr)] sm:gap-x-6";

/**
 * A harness agent's routing profile (Settings > Model): the named list of models its sessions take their models from
 * and fall along at a limit, its harness's own built-in one unless it names another. Choosing its harness's own stores
 * none, as the runtime does. The models of the chosen profile are said under it; a default model set below still
 * leads its chats. Profiles are made and edited on Admin › Harnesses › Profiles.
 */
export function HarnessProfileRow({
  harness,
  value,
  choices,
  disabled,
  onChange,
  modelLabel,
}: {
  harness: AgentHarness;
  /** The draft's profile; null for its harness's own. */
  value: string | null;
  choices: HarnessSettingChoices | null;
  disabled: boolean;
  onChange: (profile: string | null) => void;
  modelLabel: (ref: string) => string;
}) {
  const ids = useId();
  const builtIn = harness.builtInRoutingProfile;
  const profiles = choices?.routingProfiles ?? [];
  const selected = value ?? builtIn ?? "";
  const profile = profiles.find((candidate) => candidate.id === selected);
  // A profile the list no longer has (removed elsewhere) stays shown, so the draft says what it holds.
  const missing = selected !== "" && profiles.length > 0 && !profile;

  return (
    <div className={ROW} data-harness-routing-profile={selected || undefined}>
      <span id={`${ids}-label`} className="text-sm font-medium text-foreground">
        Routing profile
      </span>
      <div className="space-y-1.5">
        <Select
          name="routing-profile"
          value={selected}
          onValueChange={(id) => onChange(id === builtIn ? null : id)}
          disabled={disabled || profiles.length === 0}
        >
          <SelectTrigger className="h-8 w-full max-w-[18rem] text-xs" aria-labelledby={`${ids}-label`} aria-describedby={`${ids}-hint`}>
            <SelectValue placeholder="Its harness's own" />
          </SelectTrigger>
          <SelectContent>
            {missing ? (
              <SelectItem value={selected} disabled>
                {selected} (no longer there)
              </SelectItem>
            ) : null}
            {profiles.map((candidate) => (
              <SelectItem key={candidate.id} value={candidate.id}>
                {profileOptionLabel(candidate, harness.id)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p id={`${ids}-hint`} className="text-sm text-muted-foreground">
          {profile ? `${profileModelsLine(profile.models, modelLabel)} ` : null}
          The accounts stay {harness.displayName}&apos;s own list. Its sessions take a change when they next start.{" "}
          <Link to="/admin/harnesses/profiles" className="underline underline-offset-2 hover:text-foreground">
            Manage profiles
          </Link>
        </p>
      </div>
    </div>
  );
}

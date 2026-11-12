import { useState, type MutableRefObject } from "react";
import { useForm } from "react-hook-form";
import { useNavigate } from "react-router-dom";

import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { useProject } from "@/contexts/ProjectContext";
import { newTeamId, TeamRefusalError, type Team, type TeamUpdateInput } from "@/gateway/teamsApi";
import { TeamFormSheet, TeamSheetFoot, type SheetGuard } from "./TeamFormSheet";
import { TEAM_LIMITS } from "./team-limits";
import { useTeamActions } from "./team-queries";
import { teamPageHref } from "./team-routes";

type TeamFields = { name: string; summary: string; description: string };
const FIELDS = ["name", "summary", "description"] as const;

function fieldsOf(team: Team | undefined): TeamFields {
  return { name: team?.name ?? "", summary: team?.summary ?? "", description: team?.description ?? "" };
}

/**
 * New team and Edit team, one sheet: the team's name, its one-line summary
 * and its description, written with one call on Save. A new team is made in
 * the project on screen (none named, with Projects off, is the Default
 * Project) and opens on its own page.
 */
export function TeamSheet({
  open,
  onOpenChange,
  team,
  returnFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The team to edit; none makes a new one. */
  team?: Team;
  /** Where focus goes on close when the press that opened it focused nothing: the button that opened it. */
  returnFocus?: () => HTMLElement | null | undefined;
}) {
  return (
    <TeamFormSheet open={open} onOpenChange={onOpenChange} surface={team ? "Edit team" : "New team"} returnFocus={returnFocus}>
      {(guard) => <TeamForm team={team} guard={guard} onDone={() => onOpenChange(false)} />}
    </TeamFormSheet>
  );
}

function TeamForm({ team, guard, onDone }: { team?: Team; guard: MutableRefObject<SheetGuard>; onDone: () => void }) {
  const navigate = useNavigate();
  const actions = useTeamActions();
  const { enabled: projectsEnabled, requireProjectId, selectedProject } = useProject();
  // What the sheet opened with: only what differs from it is written.
  const [opened] = useState(() => fieldsOf(team));
  // One team id for each opening: a retry after a dropped answer, or a second
  // press, sends it again and the runtime answers the team it made.
  const [teamId] = useState(newTeamId);
  const [refusal, setRefusal] = useState<string | null>(null);
  const form = useForm<TeamFields>({ defaultValues: opened });
  const values = form.watch();
  const saving = form.formState.isSubmitting;

  const changed = FIELDS.filter((field) => values[field].trim() !== opened[field].trim());
  const canSave = changed.length > 0 && values.name.trim() !== "";
  guard.current = { dirty: changed.length > 0, saving };

  const save = async (fields: TeamFields) => {
    if (!canSave) return;
    setRefusal(null);
    try {
      if (team) {
        const input: TeamUpdateInput = {};
        for (const field of changed) input[field] = fields[field].trim();
        await actions.update(team.id, input);
        onDone();
        return;
      }
      const projectId = projectsEnabled ? requireProjectId() : null;
      if (projectsEnabled && !projectId) return;
      const made = await actions.create({
        id: teamId,
        name: fields.name.trim(),
        ...(fields.summary.trim() ? { summary: fields.summary.trim() } : {}),
        ...(fields.description.trim() ? { description: fields.description.trim() } : {}),
        ...(projectId ? { projectIds: [projectId] } : {}),
      });
      onDone();
      navigate(teamPageHref(made.id));
    } catch (cause) {
      const named = cause instanceof TeamRefusalError ? cause.field : undefined;
      const field = FIELDS.find((name) => name === named);
      const message = cause instanceof Error ? cause.message : team ? "Could not save the team." : "Could not make the team.";
      if (field) form.setError(field, { type: "server", message });
      else setRefusal(message);
    }
  };

  return (
    <Form {...form}>
      <form onSubmit={(event) => void form.handleSubmit(save)(event)} noValidate>
        <SheetHeader className="pr-8">
          <SheetTitle>{team ? "Edit team" : "New team"}</SheetTitle>
          <SheetDescription>
            {team
              ? "The team's name and what it is for."
              : projectsEnabled
                ? `A group of agents, each with a role in it. It will be in ${selectedProject?.name ?? "the selected project"}.`
                : "A group of agents, each with a role in it."}
          </SheetDescription>
        </SheetHeader>
        <div className="mt-6 space-y-4">
          <FormField
            control={form.control}
            name="name"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Name</FormLabel>
                <FormControl>
                  <Input {...field} maxLength={TEAM_LIMITS.name} placeholder="Research" autoComplete="off" />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={form.control}
            name="summary"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Summary</FormLabel>
                <FormControl>
                  <Input {...field} maxLength={TEAM_LIMITS.summary} placeholder="What this team is for, in one line" autoComplete="off" />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={form.control}
            name="description"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Description</FormLabel>
                <FormControl>
                  <Textarea
                    {...field}
                    rows={6}
                    maxLength={TEAM_LIMITS.description}
                    placeholder="The work it takes on, and how its members share it"
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </div>
        <TeamSheetFoot
          refusal={refusal}
          saving={saving}
          canSave={canSave}
          saveLabel={team ? "Save" : "Create team"}
          onCancel={onDone}
        />
      </form>
    </Form>
  );
}

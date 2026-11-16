import { useState, type MutableRefObject } from "react";
import { useForm } from "react-hook-form";
import { useNavigate } from "react-router-dom";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

import { FormSheet, FormSheetFoot, type SheetGuard } from "@/components/FormSheet";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { newTeamId, TeamRefusalError, type Team } from "@/gateway/teamsApi";
import { suggestedCopyName } from "./copy-name";
import { TEAM_LIMITS } from "./team-limits";
import { useTeamActions, useTeams } from "./team-queries";
import { teamPageHref } from "./team-routes";

/**
 * Duplicate team, from a team's Team actions menu and its row's menu on the
 * Teams page: one field, the copy's name, suggested as "<name> copy" (or
 * "<name> copy 2" and on when a team in its projects has that name). The copy
 * has the same agents as members, in the same roles, titles, notes and chart,
 * in the same projects, and no link back, so either can change alone
 * (`teams.duplicate`). Duplicate makes it and opens its page, with a toast.
 */
export function DuplicateTeamSheet({
  source,
  open,
  onOpenChange,
}: {
  /** The team to copy: the last one asked for, kept while the sheet slides out. */
  source: Team | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <FormSheet open={open} onOpenChange={onOpenChange} surface="Duplicate team">
      {(guard) => (source ? <DuplicateTeamBody source={source} guard={guard} onDone={() => onOpenChange(false)} /> : null)}
    </FormSheet>
  );
}

function DuplicateTeamBody({ source, guard, onDone }: { source: Team; guard: MutableRefObject<SheetGuard>; onDone: () => void }) {
  // Every team, to suggest a name none in the source's projects has. A read that fails, or a gateway that is not
  // connected, suggests "<name> copy", and the runtime's refusal says if it is taken. The form waits for a read in
  // flight, so a copy just made counts, and once it is up it stays up: a later refresh never unmounts the typing.
  const teams = useTeams(undefined);
  const [settled, setSettled] = useState(false);
  if (!settled && teams.fetchStatus === "idle") setSettled(true);
  if (!settled) guard.current = { dirty: false, saving: false };
  return (
    <>
      <SheetHeader className="pr-8">
        <SheetTitle>Duplicate team</SheetTitle>
        <SheetDescription>
          A new team with the same agents as {source.name}, in the same roles, titles and chart, and in the same
          projects. Changing one later leaves the other as it is.
        </SheetDescription>
      </SheetHeader>
      {settled ? (
        <DuplicateTeamForm source={source} teams={teams.data ?? []} guard={guard} onDone={onDone} />
      ) : (
        <div role="status" className="mt-6 flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 aria-hidden className="h-4 w-4 animate-spin" />
          Loading the teams...
        </div>
      )}
    </>
  );
}

function DuplicateTeamForm({
  source,
  teams,
  guard,
  onDone,
}: {
  source: Team;
  teams: Team[];
  guard: MutableRefObject<SheetGuard>;
  onDone: () => void;
}) {
  const navigate = useNavigate();
  const actions = useTeamActions();
  // One copy id for each opening: a retry after a dropped answer, or a second press, answers the copy it made.
  const [copyId] = useState(newTeamId);
  const [suggested] = useState(() => suggestedCopyName(source, teams));
  const [refusal, setRefusal] = useState<string | null>(null);
  const form = useForm<{ name: string }>({ defaultValues: { name: suggested } });
  const name = form.watch("name");
  const saving = form.formState.isSubmitting;
  const canSave = name.trim() !== "";
  guard.current = { dirty: name.trim() !== suggested, saving };

  const save = async (fields: { name: string }) => {
    if (!canSave) return;
    setRefusal(null);
    try {
      const made = await actions.duplicate(source.id, { id: copyId, name: fields.name.trim() });
      onDone();
      toast.success(`Duplicated "${source.name}" as "${made.name}"`);
      navigate(teamPageHref(made.id));
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Could not duplicate the team.";
      if (cause instanceof TeamRefusalError && cause.field === "name") form.setError("name", { type: "server", message });
      else setRefusal(message);
    }
  };

  return (
    <Form {...form}>
      <form onSubmit={(event) => void form.handleSubmit(save)(event)} noValidate>
        <div className="mt-6 space-y-4">
          <FormField
            control={form.control}
            name="name"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Name</FormLabel>
                <FormControl>
                  <Input {...field} maxLength={TEAM_LIMITS.name} autoComplete="off" />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </div>
        <FormSheetFoot refusal={refusal} saving={saving} canSave={canSave} saveLabel="Duplicate" onCancel={onDone} />
      </form>
    </Form>
  );
}

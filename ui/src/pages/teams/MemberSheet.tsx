import { forwardRef, useEffect, useId, useMemo, useRef, useState, type ComponentPropsWithoutRef, type MutableRefObject, type ReactNode } from "react";
import { ChevronDown, Loader2 } from "lucide-react";
import { useForm } from "react-hook-form";
import { Link } from "react-router-dom";
import { toast } from "sonner";

import { AgentPicker } from "@/components/AgentPicker";
import { Button } from "@/components/ui/button";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { TeamRefusalError, type MemberInput, type Team, type TeamMember } from "@/gateway/teamsApi";
import type { AgentEntry } from "@/monitors/agents";
import { MemberFace } from "./MemberFace";
import { RemoveMemberDialog } from "./RemoveMemberDialog";
import { RoleField, type RoleFields } from "./RoleField";
import { FormSheet, FormSheetFoot, type SheetGuard } from "@/components/FormSheet";
import { AgentNotesField } from "./AgentNotesField";
import { reportsToChoices } from "./team-chart";
import { TEAM_LIMITS } from "./team-limits";
import { useTeamActions } from "./team-queries";
import { isManagerRole, placeholderAgent, readRole, resolveMemberAgent, roleValue, type TeamRoster } from "./team-members";

type MemberFields = RoleFields & {
  agentId: string;
  title: string;
  reportsTo: string | null;
  summary: string;
  description: string;
};

const NOTES = ["title", "summary", "description"] as const;

/** The picker's "No one" row. Not an agent id: ids never hold a colon. */
const NO_ONE = "no-one:";

function fieldsOf(member: TeamMember | undefined): MemberFields {
  const role = readRole(member?.role ?? "");
  return {
    agentId: member?.agentId ?? "",
    roleChoice: role.choice,
    roleOther: role.other,
    title: member?.title ?? "",
    reportsTo: member?.reportsTo ?? null,
    summary: member?.summary ?? "",
    description: member?.description ?? "",
  };
}

/**
 * Add member and Edit member, one sheet: the agent (chosen when adding), its
 * role, title and who it reports to (one of the team's managers, or no one),
 * and its notes, the description among them in markdown for agents, written
 * with one `teams.member.set` on Save. A new member's place is left to the
 * runtime, which puts it last. Editing, the foot holds Remove from team, which
 * asks first; `onRemove` removes and answers whether it did.
 */
/** Why Reports to is greyed out: only a manager can be reported to, and the team has no other. */
const NO_MANAGER_REASON = "Only a manager can be reported to. Give another member the manager role first.";

export function MemberSheet({
  open,
  onOpenChange,
  team,
  member,
  roster,
  choices,
  onRemove,
  returnFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  team: Team;
  /** The member to edit; none adds one. */
  member?: TeamMember;
  roster: TeamRoster;
  /** The agents that may join, for adding. */
  choices: AgentEntry[];
  onRemove: (member: TeamMember) => Promise<boolean>;
  returnFocus?: () => HTMLElement | null | undefined;
}) {
  return (
    <FormSheet open={open} onOpenChange={onOpenChange} surface={member ? "Edit member" : "Add member"} returnFocus={returnFocus}>
      {(guard) => (
        <MemberForm
          open={open}
          team={team}
          member={member}
          roster={roster}
          choices={choices}
          guard={guard}
          onDone={() => onOpenChange(false)}
          onRemove={onRemove}
        />
      )}
    </FormSheet>
  );
}

/**
 * A picker's trigger in the look of a field, named by the label over it and
 * what it holds, with an optional muted note after the value (its
 * description). It takes the popover's props and ref, as a trigger must.
 */
const PickerTrigger = forwardRef<
  HTMLButtonElement,
  ComponentPropsWithoutRef<"button"> & { labelId: string; face?: ReactNode; text: string; muted?: boolean; note?: string }
>(({ labelId, face, text, muted, note, ...props }, ref) => {
  const valueId = useId();
  const noteId = useId();
  return (
    <Button
      ref={ref}
      type="button"
      variant="outline"
      aria-labelledby={`${labelId} ${valueId}`}
      aria-describedby={note ? noteId : undefined}
      className="h-10 w-full justify-between gap-2 px-3 font-normal"
      {...props}
    >
      <span className="flex min-w-0 items-center gap-2">
        {face}
        <span id={valueId} className={muted ? "truncate text-muted-foreground" : "truncate"}>{text}</span>
        {note ? <span id={noteId} className="shrink-0 text-xs text-muted-foreground">{note}</span> : null}
      </span>
      <ChevronDown aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
    </Button>
  );
});
PickerTrigger.displayName = "PickerTrigger";

function MemberForm({
  open,
  team,
  member,
  roster,
  choices,
  guard,
  onDone,
  onRemove,
}: {
  /** False once the sheet is dismissed, while it may still be on screen on its way out. */
  open: boolean;
  team: Team;
  member?: TeamMember;
  roster: TeamRoster;
  choices: AgentEntry[];
  guard: MutableRefObject<SheetGuard>;
  onDone: () => void;
  onRemove: (member: TeamMember) => Promise<boolean>;
}) {
  const actions = useTeamActions();
  const agentLabelId = useId();
  const reportsLabelId = useId();
  // What the sheet opened with: only what differs from it is written.
  const [opened] = useState(() => fieldsOf(member));
  const [refusal, setRefusal] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [removing, setRemoving] = useState(false);
  // Set once the sheet closes on its own account (a save landed, a removal began), so the member
  // leaving or coming back in the reads that follow says nothing.
  const closing = useRef(false);
  const form = useForm<MemberFields>({ defaultValues: opened });
  const values = form.watch();
  const saving = form.formState.isSubmitting;

  const agentId = member?.agentId ?? values.agentId;
  const role = roleValue(values.roleChoice, values.roleOther);
  const changes: Omit<MemberInput, "agentId"> = {};
  // A role read as one of the three and left alone is not written back in that word's case.
  if (role !== roleValue(opened.roleChoice, opened.roleOther)) changes.role = role;
  for (const field of NOTES) {
    if (values[field].trim() !== opened[field].trim()) changes[field] = values[field].trim();
  }
  if (values.reportsTo !== opened.reportsTo) changes.reportsTo = values.reportsTo;
  const changed = Object.keys(changes).length > 0;
  const chosen = member ? null : choices.find((entry) => entry.id === values.agentId) ?? null;
  // Adding needs the chosen agent still free to join: one that joined meanwhile (another tab, the
  // assistant) leaves the list, and setting it would write over that member as a new worker.
  const canSave = role !== "" && (member ? changed : chosen !== null);
  guard.current = { dirty: changed || (!member && agentId !== ""), saving: saving || removing };

  // Only the team's managers, matched as the runtime matches a role, and none that would close a loop.
  const reportsTo = useMemo(
    () =>
      reportsToChoices(team.members, agentId)
        .filter((m) => isManagerRole(m.role))
        .map((m) => roster.byId.get(m.agentId) ?? placeholderAgent(m.agentId)),
    [agentId, roster.byId, team.members],
  );
  const agent = member ? resolveMemberAgent(member, roster) : null;

  // A member that leaves the team while its sheet is open (the assistant, another tab) closes the
  // sheet and says so, since a save would add it back; but not while a save of it is on its way,
  // which the operator pressed, nor once the sheet is closing on its own account or was dismissed.
  const left = member !== undefined && !team.members.some((m) => m.agentId === member.agentId);
  useEffect(() => {
    if (!open || !left || !agent || saving || removing || closing.current) return;
    closing.current = true;
    toast.info(`${agent.name} is no longer in ${team.name}.`);
    onDone();
  }, [agent, left, onDone, open, removing, saving, team.name]);
  const reportsToName = values.reportsTo ? roster.byId.get(values.reportsTo)?.name || values.reportsTo : "No one";
  const reportsToAgent = values.reportsTo ? roster.byId.get(values.reportsTo) : undefined;
  // A value from before the managers-only rule (or a member who has stopped being a manager) is kept, and shown as it
  // is, until it is changed: never cleared here, and not written back by a save that leaves it alone.
  const reportsToMember = values.reportsTo ? team.members.find((m) => m.agentId === values.reportsTo) : undefined;
  const reportsToNote = !values.reportsTo || reportsTo.some((a) => a.id === values.reportsTo)
    ? undefined
    : !reportsToMember
      ? "Not in this team"
      : isManagerRole(reportsToMember.role) ? undefined : "Not a manager";
  // Nothing to choose: no manager in the team but this member, and No one already chosen. A manager left out only
  // because it would close a loop leaves the control as it is, with No one.
  const noManager = !values.reportsTo && !team.members.some((m) => m.agentId !== agentId && isManagerRole(m.role));

  const save = async (fields: MemberFields) => {
    if (!canSave) return;
    setRefusal(null);
    try {
      if (member) {
        await actions.setMember(team.id, { agentId: member.agentId, ...changes });
      } else {
        const notes: Pick<MemberInput, (typeof NOTES)[number]> = {};
        for (const field of NOTES) {
          if (fields[field].trim()) notes[field] = fields[field].trim();
        }
        // No position: the runtime puts a new member last, within the highest
        // position it takes, where one counted here could pass it and be refused.
        await actions.setMember(team.id, {
          agentId: fields.agentId,
          role,
          ...notes,
          ...(fields.reportsTo ? { reportsTo: fields.reportsTo } : {}),
        });
      }
      closing.current = true;
      onDone();
    } catch (cause) {
      const named = cause instanceof TeamRefusalError ? cause.field : undefined;
      const field = named === "role" && fields.roleChoice === "other" ? "roleOther" : NOTES.find((name) => name === named);
      const message = cause instanceof Error ? cause.message : member ? "Could not save the member." : "Could not add the member.";
      if (field) form.setError(field, { type: "server", message });
      else setRefusal(message);
    }
  };

  const remove = async () => {
    if (!member) return;
    setConfirming(false);
    setRemoving(true);
    closing.current = true;
    // On success the page closes the sheet; it stays, and can be used again, when the removal fails.
    if (!(await onRemove(member))) {
      closing.current = false;
      setRemoving(false);
    }
  };

  const textField = (name: "title" | "summary", label: string, limit: number, placeholder: string) => (
    <FormField
      control={form.control}
      name={name}
      render={({ field }) => (
        <FormItem>
          <FormLabel>{label}</FormLabel>
          <FormControl>
            <Input {...field} maxLength={limit} placeholder={placeholder} autoComplete="off" />
          </FormControl>
          <FormMessage />
        </FormItem>
      )}
    />
  );

  return (
    <Form {...form}>
      <form onSubmit={(event) => void form.handleSubmit(save)(event)} noValidate>
        <SheetHeader className="pr-8">
          <SheetTitle>{member ? "Edit member" : "Add member"}</SheetTitle>
          <SheetDescription>
            {member ? `What this agent is for in ${team.name}.` : `Choose an agent and say what it is for in ${team.name}.`}
          </SheetDescription>
        </SheetHeader>
        <div className="mt-6 space-y-5">
          {member && agent ? (
            <div className="flex items-center gap-3">
              <MemberFace agent={agent} shape="round" className="h-10 w-10" />
              <p className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{agent.name}</p>
              {agent.kind === "agent" ? (
                <Link to={`/agents/${encodeURIComponent(member.agentId)}`} className="shrink-0 text-sm font-medium text-foreground underline underline-offset-4 hover:text-primary">
                  Open agent
                </Link>
              ) : null}
            </div>
          ) : (
            <div className="space-y-2">
              <Label id={agentLabelId}>Agent</Label>
              <AgentPicker
                agents={choices}
                value={values.agentId}
                onChange={(next) => form.setValue("agentId", next, { shouldDirty: true })}
                trigger={(
                  <PickerTrigger
                    labelId={agentLabelId}
                    face={chosen ? <MemberFace agent={{ kind: "agent", agent: chosen, name: chosen.name }} shape="round" className="h-5 w-5" /> : undefined}
                    text={chosen ? chosen.name || chosen.id : "Choose an agent"}
                    muted={!chosen}
                  />
                )}
              />
            </div>
          )}
          <RoleField />
          {textField("title", "Title", TEAM_LIMITS.title, "Legal reviewer")}
          <div className="space-y-2">
            <Label id={reportsLabelId}>Reports to</Label>
            <AgentPicker
              agents={reportsTo}
              value={values.reportsTo ?? NO_ONE}
              specialOption={{ value: NO_ONE, label: "No one" }}
              onChange={(next) => form.setValue("reportsTo", next === NO_ONE ? null : next, { shouldDirty: true })}
              trigger={(
                <PickerTrigger
                  labelId={reportsLabelId}
                  face={reportsToAgent ? <MemberFace agent={{ kind: "agent", agent: reportsToAgent, name: reportsToName }} shape="round" className="h-5 w-5" /> : undefined}
                  text={noManager ? "Add a manager" : reportsToName}
                  muted={noManager}
                  note={reportsToNote}
                  disabled={noManager}
                />
              )}
            />
            {/* A disabled control is skipped by Tab, so its reason is also written out where it can be read. */}
            {noManager ? <p className="text-xs text-muted-foreground">{NO_MANAGER_REASON}</p> : null}
          </div>
          {textField("summary", "Summary", TEAM_LIMITS.summary, "What it is for in this team, in one line")}
          <FormField
            control={form.control}
            name="description"
            render={({ field }) => (
              <AgentNotesField
                field={field}
                help="This agent's role in the team, read by agents choosing who does the work."
                placeholder={"## When to give it this team's work\n- And when another member is the better choice"}
              />
            )}
          />
        </div>
        <FormSheetFoot
          refusal={refusal}
          saving={saving}
          canSave={canSave && !removing}
          saveLabel={member ? "Save" : "Add member"}
          onCancel={onDone}
          start={member ? (
            <Button
              type="button"
              variant="outline"
              className="gap-1.5 border-destructive/30 text-destructive hover:bg-destructive/10 hover:text-destructive"
              disabled={saving || removing}
              onClick={() => setConfirming(true)}
            >
              {removing ? <Loader2 aria-hidden className="h-4 w-4 animate-spin" /> : null}
              Remove from team
            </Button>
          ) : undefined}
        />
      </form>
      {member && agent ? (
        <RemoveMemberDialog
          open={confirming}
          name={agent.name}
          teamName={team.name}
          onCancel={() => setConfirming(false)}
          onConfirm={() => void remove()}
        />
      ) : null}
    </Form>
  );
}

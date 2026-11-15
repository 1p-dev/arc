import { useId, useState } from "react";
import { Link as RouterLink } from "react-router-dom";
import { ChevronRight, Globe, Loader2, Lock, TriangleAlert, Unplug, type LucideIcon } from "lucide-react";
import { toast } from "sonner";
import { SECTION_LIST_CLASS, SubsectionHeader } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { Switch } from "@/components/ui/switch";
import { agentIdFromSessionKey } from "@/components/dashboard/run-rows";
import { AllAgentsModeConfirm } from "@/components/permissions/AllAgentsModeConfirm";
import { PermissionModeTiles } from "@/components/permissions/PermissionModeTiles";
import { planAllAgentsMode, type AllAgentsModePlan } from "@/components/permissions/all-agents-mode";
import { useAgentPermissions } from "@/components/permissions/useAgentPermissions";
import { setAgentMode, type ApprovalsEdit } from "@/gateway/execPermissions";
import { agentPermissionSurface, UNCLASSIFIED_AGENT_CONTROL_REASON } from "@/lib/agent-detail-policy";
import { PERMISSION_MODES, permissionTabPath, type PermissionModeChoice } from "@/lib/permissionModes";
import { useAgentsMonitor } from "@/monitors/hooks";
import { ChatWideSettingRow } from "./ChatWideSettingRow";

/** What the page says for an agent the levels do not govern, in the agent page's words. */
const NOT_GOVERNED: Readonly<Record<string, { icon: LucideIcon; text: string }>> = {
  sandboxed: { icon: Lock, text: "Sandboxed: its commands run in its jail, so its tools decide what it can do." },
  remote: { icon: Globe, text: "Its permissions are set on the instance it runs on." },
  passthrough: { icon: Unplug, text: "No tools: it only relays to its model." },
  unclassified: { icon: Lock, text: UNCLASSIFIED_AGENT_CONTROL_REASON },
};

function plural(count: number, one: string): string {
  return `${count} ${count === 1 ? one : `${one}s`}`;
}

/**
 * Chat settings › All chats › Security › Permissions for <agent> (Frank, 2026-11-15: "in the modal you can have a
 * setting for the current agent (with switch to set it for all agents, with a warning/confirm)"). The level is the
 * agent's, so it applies to all of that agent's chats, which is why it stands under All chats. It is the agent page's
 * own control (`PermissionModeTiles`) on the same storage (`useAgentPermissions`: exec-approvals.json through
 * `exec.approvals.get` and `exec.approvals.set`), with each level's one line in its tile. Choosing a level gives the
 * agent its own setting, as the agent page does, with no question asked. With **Set for all agents** on, choosing a
 * level asks first (`AllAgentsModeConfirm`) and then writes `planAllAgentsMode`'s one edit. The programs list and
 * the site default stay on the agent's Permissions page, which the link at the foot opens.
 */
export function ChatAgentPermissions({ sessionKey, agentId: givenAgentId }: { sessionKey: string | null; agentId?: string }) {
  const headingId = useId();
  const { data: roster } = useAgentsMonitor();
  // The chat's agent; on the new chat page, which has no chat yet, the agent the next chat starts with.
  const agentId = agentIdFromSessionKey(sessionKey ?? undefined) ?? givenAgentId ?? roster?.defaultId ?? "main";
  const agent = roster?.agents.find((entry) => entry.id === agentId);
  const name = agent?.name?.trim() || agentId;
  const surface = roster ? agentPermissionSurface(agent) : null;
  const permissions = useAgentPermissions(agentId, surface === "modes");
  const [forAll, setForAll] = useState(false);
  const [plan, setPlan] = useState<AllAgentsModePlan | null>(null);
  const { view, saving } = permissions;

  const save = async (edit: ApprovalsEdit) => {
    const result = await permissions.apply(edit);
    if (!result.ok) toast.error(result.error ?? "Could not save the permission settings.");
  };

  const choose = (next: PermissionModeChoice) => {
    if (next === "custom" || saving || !view) return;
    if (forAll) {
      setPlan(planAllAgentsMode(permissions.file ?? { version: 1 }, roster?.agents ?? [], next));
      return;
    }
    if (view.ownMode === next) return;
    void save(setAgentMode(agentId, next));
  };

  return (
    <section aria-labelledby={headingId} data-chat-agent-permissions className="space-y-3">
      <SubsectionHeader
        headingId={headingId}
        title={`Permissions for ${name}`}
        description={`What ${name} may run on this computer without asking you. It applies to all of ${name}'s chats.`}
      />
      {surface === null || (surface === "modes" && !view && !permissions.error) ? (
        <Notice role="status">
          <Loader2 aria-hidden="true" className="animate-spin" />
          <NoticeText className="text-muted-foreground">Loading permissions...</NoticeText>
        </Notice>
      ) : surface !== "modes" ? (
        <NotGoverned surface={surface} />
      ) : permissions.error && !view ? (
        <Notice tone="danger" accent>
          <TriangleAlert aria-hidden="true" />
          <NoticeText>{permissions.error}</NoticeText>
          <NoticeEnd>
            <Button type="button" variant="outline" size="sm" className="h-8 text-xs" onClick={() => void permissions.refetch()}>
              Retry
            </Button>
          </NoticeEnd>
        </Notice>
      ) : view ? (
        <>
          <div className={SECTION_LIST_CLASS}>
            <div className="space-y-3 px-5 py-4">
              <PermissionModeTiles
                label={`Permissions for ${name}`}
                choices={PERMISSION_MODES}
                selected={view.mode}
                inherited={view.source !== "agent"}
                disabled={saving}
                described
                onChoose={choose}
              />
              <p data-permission-source className="text-xs leading-[18px] text-muted-foreground">
                {!view.mode
                  ? `Not set yet (behaves as before). Choosing a level starts it for ${name}.`
                  : view.source === "agent"
                    ? `${name}'s own setting.`
                    : `${name} follows the site default. Choosing a level gives ${name} its own.`}
                {permissions.changeCount > 0
                  ? ` Plus ${plural(permissions.changeCount, "individual change")}, kept whichever level you choose.`
                  : ""}
              </p>
            </div>
            <ChatWideSettingRow
              title="Set for all agents"
              help="Choosing a level then sets it for every agent, and for agents made later, after you confirm."
              control={(titleId) => (
                <Switch
                  aria-labelledby={titleId}
                  checked={forAll}
                  onCheckedChange={(next) => {
                    setForAll(next);
                    // A fresh read for the confirmation's counts; the write itself replays on a fresh read if the
                    // file changed after (applyApprovalsEdit).
                    if (next) void permissions.refetch();
                  }}
                  data-permissions-for-all
                />
              )}
            />
          </div>
          <RouterLink
            to={permissionTabPath(agentId)}
            className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
          >
            {`Allowed and blocked programs, and the site default, are on ${name}'s Permissions page`}
            <ChevronRight aria-hidden="true" className="h-3.5 w-3.5" />
          </RouterLink>
        </>
      ) : null}
      <AllAgentsModeConfirm
        plan={plan}
        onCancel={() => setPlan(null)}
        onConfirm={(confirmed) => {
          setPlan(null);
          void save(confirmed.edit);
        }}
      />
    </section>
  );
}

/** One neutral line for an agent the levels do not govern: the shared notice surface, its icon in the icon column. */
function NotGoverned({ surface }: { surface: string }) {
  const { icon: Icon, text } = NOT_GOVERNED[surface] ?? NOT_GOVERNED.unclassified;
  return (
    <Notice data-permissions-not-governed={surface}>
      <Icon aria-hidden="true" />
      <NoticeText>{text}</NoticeText>
    </Notice>
  );
}

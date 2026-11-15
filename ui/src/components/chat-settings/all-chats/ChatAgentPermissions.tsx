import { useId, useState } from "react";
import { Link as RouterLink } from "react-router-dom";
import { ChevronRight, Globe, Loader2, Lock, TriangleAlert, Unplug, type LucideIcon } from "lucide-react";
import { toast } from "sonner";
import { SECTION_LIST_CLASS, SubsectionHeader } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { DefaultModeConfirm } from "@/components/permissions/DefaultModeConfirm";
import { PermissionModeTiles } from "@/components/permissions/PermissionModeTiles";
import { planDefaultMode, type DefaultModePlan } from "@/components/permissions/default-mode";
import { useAgentPermissions } from "@/components/permissions/useAgentPermissions";
import { setAgentMode, type ApprovalsEdit } from "@/gateway/execPermissions";
import { agentPermissionSurface, UNCLASSIFIED_AGENT_CONTROL_REASON } from "@/lib/agent-detail-policy";
import { PERMISSION_MODE_LABELS, PERMISSION_MODES, permissionTabPath, type PermissionModeChoice } from "@/lib/permissionModes";
import { GlobalSettingsDivider } from "./GlobalSettingsDivider";
import { useChatAgent } from "./useChatAgent";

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
 * Chat settings › All chats › Security's permission levels, in two parts with the Global settings line between them
 * (Frank, 2026-11-15: "instead of a switch on that modal, let's just put a dividing line --global settings--"; it
 * replaced the Set for all agents switch).
 *
 * - **Permissions for <agent>**, the chat's agent's own level. The level is the agent's, so it applies to all of that
 *   agent's chats, which is why it stands under All chats. **Use global default** stands over the three levels, so the
 *   agent can go back to following the default, and the chosen tile is the level in effect. Choosing saves at once,
 *   with no question, as the agent page does (`setAgentMode`, a level or none).
 * - **Default for all agents**, under the line: the site default, the level every agent without its own runs under
 *   and every agent made later starts on. Choosing one asks first (`DefaultModeConfirm`, stronger for Everything) and
 *   then sets the default alone (`planDefaultMode`); agents with a level of their own keep it.
 *
 * Both draw the agent page's own control (`PermissionModeTiles`) on the same storage (`useAgentPermissions`:
 * exec-approvals.json through `exec.approvals.get` and `exec.approvals.set`), with each level's one line in its tile.
 * The programs list stays on the agent's Permissions page, which the link under the agent's part opens.
 */
export function ChatAgentPermissions({ sessionKey, agentId: givenAgentId }: { sessionKey: string | null; agentId?: string }) {
  const headingId = useId();
  const defaultHeadingId = useId();
  const { roster, agentId, agent, name } = useChatAgent(sessionKey, givenAgentId);
  const surface = roster ? agentPermissionSurface(agent) : null;
  // The file is read for the default whatever the agent; its tool changes only for an agent the levels govern.
  const permissions = useAgentPermissions(agentId, roster !== undefined, { tools: surface === "modes" });
  const [plan, setPlan] = useState<DefaultModePlan | null>(null);
  const { view, saving } = permissions;

  const save = async (edit: ApprovalsEdit) => {
    const result = await permissions.apply(edit);
    if (!result.ok) toast.error(result.error ?? "Could not save the permission settings.");
  };

  const chooseOwn = (next: PermissionModeChoice) => {
    if (next === "custom" || saving || !view || view.ownMode === next) return;
    void save(setAgentMode(agentId, next));
  };

  const followDefault = () => {
    if (saving || !view || view.ownMode === null) return;
    void save(setAgentMode(agentId, null));
  };

  const chooseDefault = (next: PermissionModeChoice) => {
    if (next === "custom" || saving || !view || view.siteMode === next) return;
    setPlan(planDefaultMode(permissions.file ?? { version: 1 }, roster?.agents ?? [], next));
  };

  const failed = permissions.error && !view;

  return (
    <>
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
        ) : failed ? (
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
                  selected={view.ownMode}
                  inherited={false}
                  disabled={saving}
                  described
                  onChoose={chooseOwn}
                  followDefault={{ chosen: view.ownMode === null, siteMode: view.siteMode, onChoose: followDefault }}
                />
                <p data-permission-source className="text-xs leading-[18px] text-muted-foreground">
                  {view.ownMode
                    ? `${name} runs under its own level, ${PERMISSION_MODE_LABELS[view.ownMode]}.`
                    : view.siteMode
                      ? `${name} runs under the default for all agents, ${PERMISSION_MODE_LABELS[view.siteMode]}.`
                      : `Not set yet (behaves as before). Choosing a level starts it for ${name}.`}
                  {permissions.changeCount > 0
                    ? ` Plus ${plural(permissions.changeCount, "individual change")}, kept whichever level you choose.`
                    : ""}
                </p>
              </div>
            </div>
            <RouterLink
              to={permissionTabPath(agentId)}
              className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
            >
              {`Allowed and blocked programs are on ${name}'s Permissions page`}
              <ChevronRight aria-hidden="true" className="h-3.5 w-3.5" />
            </RouterLink>
          </>
        ) : null}
      </section>

      {view ? (
        <>
          <GlobalSettingsDivider />
          <section aria-labelledby={defaultHeadingId} data-default-permissions className="space-y-3">
            <SubsectionHeader
              headingId={defaultHeadingId}
              title="Default for all agents"
              description="The level every agent without its own runs under, and every agent made later starts on."
            />
            <div className={SECTION_LIST_CLASS}>
              <div className="px-5 py-4">
                <PermissionModeTiles
                  label="Default for all agents"
                  choices={PERMISSION_MODES}
                  selected={view.siteMode}
                  inherited={false}
                  disabled={saving}
                  described
                  onChoose={chooseDefault}
                />
              </div>
            </div>
          </section>
        </>
      ) : null}
      <DefaultModeConfirm
        plan={plan}
        onCancel={() => setPlan(null)}
        onConfirm={(confirmed) => {
          setPlan(null);
          void save(confirmed.edit);
        }}
      />
    </>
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

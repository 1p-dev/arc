import { Link, useLocation } from "react-router-dom";
import { Layers } from "lucide-react";
import { rememberChatSettingsOpener } from "@/components/chat-settings/chat-settings-opener";
import { CHAT_POOL_SETTINGS_ADDRESS, linkToChatSettings } from "@/components/chat-settings/chat-settings-link";
import { ComposerActionTooltip } from "@/components/chat/ComposerActionTooltip";
import { TOUCH_REACH, WARN_TEXT } from "@/components/chat/model-picker/pickerStyles";
import { useChatModelOptional } from "@/contexts/ChatModelContext";
import { parseAgentIdFromKey } from "@/contexts/SessionContext";
import { DEFAULT_POOL_ID, DEFAULT_POOL_NAME, useAccountPools } from "@/gateway/accountPools";
import {
  useEffectiveHarnessPool,
  type EffectiveHarnessPoolResponse,
  type EffectivePoolSource,
} from "@/gateway/harnessManager";
import { harnessPoolStateKey, harnessSettingsFault, useHarnessPool } from "@/gateway/harnessPool";
import { isActivePoolUnreadable, NO_POOL_CONTEXT } from "@/gateway/poolContext";
import { acpHarnessDisplayName } from "@/lib/acp-harness";
import { cn } from "@/lib/utils";
import { useAgentList } from "@/monitors/hooks";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";
import {
  RESTART_IF_IT_KEEPS_HAPPENING,
  settingsFaultLabel,
  settingsFaultStops,
  settingsFaultTitle,
} from "@/pages/admin/harnesses/harness-settings-fault-words";
import { CODERS_TAB_PATH, harnessPath, harnessTransportMode } from "@/pages/admin/harnesses/model";
import { MANAGE_POOLS_PATH } from "./AccountPoolChooser";
import { useChoosesPoolOn } from "./harness-chat-pool";
import { chipPresentation, inForceSentence, withPoolDraft } from "./pool-chooser-model";

/** What the chip calls the chat's agent: a coder is a harness agent, which Admin › Harnesses › Coders lists. */
type AgentWord = "coder" | "agent";

function managedOn(agentWord: AgentWord): string {
  return agentWord === "coder" ? "Admin › Harnesses" : "Accounts & Pools";
}

function harnessSourceTag(source: EffectivePoolSource, agentWord: AgentWord): string | null {
  switch (source) {
    case "session":
      return "Chat";
    case "project":
      return "Project";
    case "agent":
      return agentWord === "coder" ? "Coder" : "Agent";
    case "harness":
    case "legacy":
      return null;
  }
}

function harnessSourcePhrase(source: EffectivePoolSource, agentWord: AgentWord): string {
  switch (source) {
    case "session":
      return "from this chat";
    case "project":
      return "from this project";
    case "agent":
      return `from this ${agentWord}`;
    case "harness":
    case "legacy":
      return "harness default";
  }
}

function unreadableWhere(source: EffectivePoolSource, harnessName: string, agentWord: AgentWord): string {
  switch (source) {
    case "session":
      return "this chat";
    case "project":
      return "this chat's project";
    case "agent":
      return `this ${agentWord}`;
    case "harness":
    case "legacy":
      return harnessName;
  }
}

/** The pool that pays, as the chat's own read says it. */
type EffectivePool = Pick<EffectiveHarnessPoolResponse, "source" | "poolId" | "poolName" | "unreadable">;

function effectiveDescription(
  effective: EffectivePool,
  name: string,
  harnessName: string,
  agentWord: AgentWord,
): string {
  const page = managedOn(agentWord);
  if (effective.unreadable) {
    const where = unreadableWhere(effective.source, harnessName, agentWord);
    const idNote = effective.poolId ? ` (${effective.poolId})` : "";
    return `The account pool set on ${where}${idNote} could not be read, so runs stop rather than falling through. Fix it on ${page}.`;
  }
  switch (effective.source) {
    case "session":
      return `${name} is in force for this chat. Manage pools on ${page}.`;
    case "project":
      return `${name} is in force: set by this chat's project. Manage pools on ${page}.`;
    case "agent":
      return `${name} is in force: set on this ${agentWord}. Manage pools on ${page}.`;
    case "harness":
    case "legacy":
      return `${name} is in force: ${harnessName}'s fallback pool. Change it on Admin › Harnesses.`;
  }
}

/**
 * The composer's account pool chip on a coding harness's chat: read-only icon. Reads the chat's effective pool via
 * `harnesses.pool.effective` (session -> project -> coder -> harness fallback, fail-closed when unreadable). When the
 * chat has not started yet, or that read has no answer, it goes by the chat's route, and names the harness's bound pool
 * only once the route says that no chat, project or coder pool is set. Hidden until one of them has answered, when only
 * one pool exists (unless the effective pool is unreadable), or when the harness runs on its own sign-in. On a coder's
 * chat it says so once neither of them could tell which pool pays.
 *
 * An ordinary agent can have a chat on a harness too. Coders doesn't list it, and its pool can be changed for the chat,
 * so its chip opens the chat's Account pool page, or Accounts & Pools while the pool can't be read. It also shows when
 * the pool was deleted and only one is left, since that page is the way on. With no pool set, its read names the
 * Default Pool from `agent`; the chat's route says whether that is the agent's own pool or none was set. Until its read
 * answers it has no chip: the harness's bound pool isn't its.
 *
 * A pool picked before the first message (possible while Arc is picked under Run on) goes with that message wherever the
 * chat then starts, and the runtime puts it before every other pool. So it is named here first, until the chat's own
 * route says what was stored. The exception is an agent whose own harness runs on its own sign-in: at its usual place
 * that sign-in pays whatever pool is picked, so no pool is named; on another harness the picked pool decides.
 *
 * A coder's last fallback is the pool of the harness it is set up on, also in a chat that runs on another. While that
 * harness's saved settings are damaged or can't be read, the chip says so and names no pool.
 */
export function HarnessPoolChip({
  harness,
  sessionKey,
}: {
  harness: string;
  sessionKey?: string | null;
}) {
  const { pools, supported } = useAccountPools();
  const { view, error: viewError } = useHarnessPool(harness);
  const model = useChatModelOptional();
  const location = useLocation();
  const choosesPool = useChoosesPoolOn(harness, sessionKey, view);
  // Where the chat's pool can be changed, a route from before the change names the old one.
  // After a failed read the route is an older answer too: a pool may have been set since, on the project, the agent or,
  // by an approved card, on the chat itself, so it names none.
  const routeFailed = model?.poolRouteFailed === true;
  const chat =
    model && (routeFailed || (choosesPool && model.poolContextOutdated))
      ? { ...model, poolContext: NO_POOL_CONTEXT }
      : model;
  const poolDraft = chat?.poolDraft ?? null;
  // Goes by the harness's name until `view` is read, or when that fails, so no pool is named meanwhile.
  const ownSignIn = harnessTransportMode(harness, view) === "machine-signed-in";
  // `harness` is the agent's own one, also while Run on names another.
  const usualPlace = !chat?.runOn || chat.runOn === harness;
  const drafted =
    poolDraft && !(usualPlace && ownSignIn) ? withPoolDraft(NO_POOL_CONTEXT, poolDraft, pools).activePool : null;
  const agentId = sessionKey ? parseAgentIdFromKey(sessionKey) : null;
  // A deleted pool is named like a pick: the chat stays on it, and the chat's own read doesn't say that it is gone.
  const chatRoute = choosesPool && chat?.agentId === agentId ? chat.poolContext.activePool : null;
  const deletedPool = chatRoute && !chatRoute.exists && !isActivePoolUnreadable(chatRoute) ? chatRoute : null;
  const picked = drafted ?? deletedPool;
  // Only an agent the roster describes as running on Arc itself: an undescribed one keeps the coder's words and link.
  const agent = useAgentList().find((entry) => entry.id === agentId);
  const ordinaryAgent = agent?.executionKind === "embedded";
  const payerHarness = agent?.harness?.id ?? harness;
  const payerRead = useHarnessPool(payerHarness, { enabled: payerHarness !== harness });
  const payerView = payerHarness === harness ? view : payerRead.view;
  const payerViewError = payerHarness === harness ? viewError : payerRead.error;
  // Not read while a pick stands: an answer from before the pick was stored would be kept after it.
  const {
    effective,
    supported: effectiveSupported,
    loading,
    outdated,
  } = useEffectiveHarnessPool(harness, poolDraft ? null : sessionKey, harnessPoolStateKey(payerView));
  const answered = effectiveSupported ? effective : null;

  // Until the chat's own read answers, or when it fails, its route already names a pool set on the chat itself, or for a
  // coder on the agent or the project. A new chat has no read of its own, only the route. The route's other sources
  // don't hold on a harness: a coder's last fallback is the harness's pool, not the Default Pool.
  const route = chat?.poolContext.activePool ?? null;
  const routed = chat?.agentId === agentId ? route : null;
  // After a switch of project a new chat keeps the last project's route until the next one answers, or for good when
  // that fails. Nothing is known about this project's pool then, so the harness's doesn't stand in for it either.
  const routeProjectId = chat?.poolContext.projectPoolPolicy?.projectId;
  const routeOfOtherProject =
    !sessionKey && Boolean(routeProjectId) && routeProjectId !== (chat?.blankChatProjectId ?? DEFAULT_PROJECT_ID);
  const coderRoute = ordinaryAgent ? null : sessionKey ? routed : route;
  const above = coderRoute?.source === "agent" || coderRoute?.source === "project" ? coderRoute : null;
  const aboveWorks = above !== null && above.exists && !isActivePoolUnreadable(above);
  const routePool = routed?.source === "session_explicit" ? routed : aboveWorks ? null : above;
  const named = picked ?? (answered ? null : routePool);
  // In the shape of the chat's own read, so the chip says the same before and after it answers.
  const read: EffectivePool | null =
    answered ??
    (above && aboveWorks
      ? { source: above.source === "agent" ? "agent" : "project", poolId: above.id, poolName: above.name, unreadable: false }
      : null);
  const unreadable = read?.unreadable === true;

  // Said only once it is known that no pool above the harness's pays. A kept answer can still name the harness's pool
  // from before its settings were damaged, so the harness's own read goes before it.
  const waiting = loading || (!sessionKey && chat?.modelReady === false);
  const onHarnessPool = read ? read.source === "harness" || read.source === "legacy" : !waiting && !routeFailed;
  const payerFault = ordinaryAgent ? null : harnessSettingsFault(payerView);
  const fault = !named && onHarnessPool ? payerFault : null;
  // Without the chat's own read there is only the harness's pool to show. An ordinary agent's chat never runs on it, and
  // a coder's does only when its route has said that no pool is set above it.
  const noneAbove = coderRoute?.source === "default" && !isActivePoolUnreadable(coderRoute);
  const unknown = !named && !read && !fault && !noneAbove;
  // A coder set up on a harness with its own sign-in has no harness pool to fall back to.
  const noHarnessPool = harnessTransportMode(payerHarness, payerView) === "machine-signed-in";
  // Settings read well, but looking up the harness's bound pool failed: never guess Default Pool.
  // In a started chat on an unbound harness, harnesses.pool.effective answers source "legacy" with no pool id.
  const legacyNoPool = read !== null && !read.unreadable && read.source === "legacy" && !read.poolId?.trim();
  const harnessPoolUnavailable =
    !ordinaryAgent &&
    !named &&
    !fault &&
    !noHarnessPool &&
    payerView?.poolUnreadable === true &&
    ((!read && noneAbove) || legacyNoPool);
  // The reads are done and none could tell which pool pays: said, so the icon doesn't stay away without a word.
  const harnessPoolUnread =
    noneAbove && !named && !read && !loading && !noHarnessPool && !payerView && Boolean(payerViewError);
  const payerUnread =
    !ordinaryAgent &&
    !picked &&
    (harnessPoolUnread || (unknown && !loading && (routeFailed || (coderRoute !== null && !routeOfOtherProject))));
  const warns =
    payerUnread ||
    harnessPoolUnavailable ||
    (named ? !named.exists || isActivePoolUnreadable(named) : unreadable || fault !== null);

  if (!supported) return null;
  if (!picked && routeOfOtherProject) return null;
  // While the pools can't be read, the list holds the Default Pool alone, however many there are.
  const poolsUnread = !answered && coderRoute !== null && isActivePoolUnreadable(coderRoute);
  if (
    !picked &&
    (ownSignIn || (pools.length <= 1 && !unreadable && !fault && !poolsUnread && !harnessPoolUnavailable))
  ) {
    return null;
  }
  if (unknown && !payerUnread) return null;
  // No read has named a pool, so there is none to say it pays with.
  if (
    !payerUnread &&
    !harnessPoolUnavailable &&
    !named &&
    (!payerView || payerView.poolUnreadable) &&
    !unreadable &&
    !read?.poolId?.trim()
  ) {
    return null;
  }
  // Being read again after the harness's settings changed, or for the first time while they are damaged.
  if (!payerUnread && !harnessPoolUnavailable && !named && !fault && (outdated || (!read && waiting && payerFault))) {
    return null;
  }
  if (!payerUnread && !harnessPoolUnavailable && !named && !fault && !unreadable && !read?.poolId?.trim() && noHarnessPool) {
    return null;
  }

  // The harness whose pool the words are about.
  const harnessName = acpHarnessDisplayName(payerHarness);
  const agentWord: AgentWord = ordinaryAgent ? "agent" : "coder";

  let poolId: string;
  let name: string;
  let tag: string | null = null;
  let quiet = true;
  let title: string;
  let description: string;
  let sourceAttr: EffectivePoolSource | undefined;
  let to = harnessPath(payerHarness);

  if (payerUnread) {
    poolId = "unreadable";
    name = "Couldn't be read";
    quiet = false;
    title = "Couldn't read which pool pays";
    description = `If you send a message, an account you can't see here may pay for it. Reload the page to try again. ${RESTART_IF_IT_KEEPS_HAPPENING}`;
    to = CODERS_TAB_PATH;
  } else if (named) {
    poolId = named.id;
    ({ name, tag, quiet } = chipPresentation(named));
    title = `Account pool: ${name}`;
    description =
      poolDraft && !poolDraft.sent
        ? `${inForceSentence(named)} To change it, choose Arc under Run on, or start a new chat.`
        : inForceSentence(named);
    sourceAttr = named.source === "agent" || named.source === "project" ? named.source : "session";
    to = named.exists ? `${MANAGE_POOLS_PATH}?pool=${encodeURIComponent(named.id)}` : MANAGE_POOLS_PATH;
  } else if (fault) {
    const usesPool = harnessTransportMode(payerHarness, payerView) === "endpoint-routed";
    poolId = "unreadable";
    name = settingsFaultLabel(fault, usesPool);
    quiet = false;
    title = settingsFaultTitle(harnessName, fault, usesPool);
    description = settingsFaultStops(harnessName, fault, usesPool);
    sourceAttr = read?.source;
    to = harnessPath(payerHarness);
  } else if (harnessPoolUnavailable) {
    poolId = "unreadable";
    name = "Pool unavailable";
    tag = "Unavailable";
    quiet = false;
    title = "Pool unavailable";
    description = `If you send a message, an account you can't see here may pay for it. Reload the page to try again. ${RESTART_IF_IT_KEEPS_HAPPENING}`;
    sourceAttr = read?.source ?? "harness";
    to = harnessPath(payerHarness);
  } else if (read) {
    sourceAttr = read.source;
    if (read.unreadable) {
      poolId = read.poolId?.trim() || "unreadable";
      name = read.poolId?.trim() || "Unavailable";
      tag = "Unavailable";
      quiet = false;
      title = "Pays with: unavailable";
      description = effectiveDescription(read, name, harnessName, agentWord);
      if (ordinaryAgent && read.source === "agent" && poolId === DEFAULT_POOL_ID) {
        // Also what the runtime sends when no pool is set, so it doesn't say the agent has one.
        name = DEFAULT_POOL_NAME;
        description = `${name} could not be read, so runs stop rather than falling through. Fix it on ${managedOn(agentWord)}.`;
      }
      to =
        read.source === "harness" || read.source === "legacy"
          ? harnessPath(payerHarness)
          : ordinaryAgent
            ? MANAGE_POOLS_PATH
            : CODERS_TAB_PATH;
    } else {
      poolId = read.poolId?.trim() || payerView?.poolId?.trim() || DEFAULT_POOL_ID;
      const pool = pools.find((entry) => entry.id === poolId);
      name =
        pool?.name ??
        read.poolName ??
        (read.source === "legacy" ? payerView?.poolName : undefined) ??
        (poolId === DEFAULT_POOL_ID ? DEFAULT_POOL_NAME : poolId);
      tag = harnessSourceTag(read.source, agentWord);
      quiet = read.source === "harness" || read.source === "legacy";
      title = `Pays with: ${name} · ${harnessSourcePhrase(read.source, agentWord)}`;
      description = effectiveDescription(read, name, harnessName, agentWord);
      to = quiet ? harnessPath(payerHarness) : CODERS_TAB_PATH;
      if (ordinaryAgent && !quiet) {
        to = pool ? `${MANAGE_POOLS_PATH}?pool=${encodeURIComponent(poolId)}` : MANAGE_POOLS_PATH;
        const routed = chat?.agentId === agentId ? chat.poolContext.activePool : null;
        const routeAgrees = routed?.id === poolId && routed.exists && !routed.storeUnavailableFenced;
        const ownPool = routeAgrees && routed.source === "agent";
        if (read.source === "agent" && poolId === DEFAULT_POOL_ID && !ownPool) {
          const noneSet = routeAgrees && routed.source === "default";
          tag = null;
          quiet = noneSet;
          title = `Pays with: ${name}`;
          const why = noneSet ? inForceSentence(routed) : `${name} is in force.`;
          description = `${why} Manage pools on ${managedOn(agentWord)}.`;
        }
      }
    }
  } else {
    poolId = payerView?.poolId?.trim() || DEFAULT_POOL_ID;
    const pool = pools.find((entry) => entry.id === poolId);
    name = pool?.name ?? payerView?.poolName ?? (poolId === DEFAULT_POOL_ID ? DEFAULT_POOL_NAME : poolId);
    title = `Pays with: ${name} · harness default`;
    description = `${name} is in force: ${harnessName}'s fallback pool. A chat, project or coder pool overrides it. Change it on Admin › Harnesses.`;
  }

  // Not before a pick made in the draft has settled, nor while the pool can't be read, when that page can change nothing,
  // nor where the runtime names a harness's pool.
  const settings =
    choosesPool &&
    sessionKey &&
    !poolDraft &&
    !unreadable &&
    !(named && isActivePoolUnreadable(named)) &&
    sourceAttr !== "harness" &&
    sourceAttr !== "legacy"
      ? linkToChatSettings(location, sessionKey, CHAT_POOL_SETTINGS_ADDRESS)
      : null;
  if (settings) description = `${description} Change it in Chat settings.`;

  return (
    <>
      <span aria-hidden className="mx-0.5 h-4 w-px shrink-0 bg-border" />
      <ComposerActionTooltip icon={<Layers className="h-4 w-4" />} title={title} description={description}>
        <Link
          to={settings?.to ?? to}
          state={settings?.state}
          onClick={(event) => {
            if (settings) rememberChatSettingsOpener(event.currentTarget);
          }}
          data-composer-pool-trigger
          data-composer-pool-readonly={poolId}
          data-pool-source={sourceAttr}
          data-pool-quiet={quiet ? "true" : undefined}
          data-pool-name={name}
          className={cn(
            "relative inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px] transition-colors",
            "hover:bg-accent hover:text-foreground",
            warns ? WARN_TEXT : quiet ? "text-muted-foreground" : "text-foreground",
          )}
        >
          <span aria-hidden className={cn(TOUCH_REACH, "-inset-2")} />
          <span className="sr-only">
            Account pool: {name}
            {tag ? `, ${tag}` : ""}
          </span>
          <Layers className="h-4 w-4 shrink-0" aria-hidden />
        </Link>
      </ComposerActionTooltip>
    </>
  );
}

import { hasDynamicSurface } from "../../sessions/surface-presence.js";
import type { PromptConfig } from "../prompt-config/config.js";
import { isFlowEditorSession } from "../session-directives/flow-editor.js";
import { isForgeSession } from "../session-directives/forge.js";
import { resolveSkillWithContext } from "../skills/resolution.js";
import { resolveSkillVisibility } from "../skills/visibility-resolve.js";
/**
 * The skills half of the context phase: the resolved tiers, the disk-safeguard
 * duplicate removal, the forge, flow-editor, channel and attachment
 * injections, and the cache-ordered rendering. Split out of builder-hook.ts
 * (plugin-migration chunk 22, the large-file ruling), body verbatim by line
 * range; the closure's captures are the parameters and the three outer
 * assignments became the return.
 */
import { getLatestUserText, hasSiteContextMarker } from "./helpers.js";
import { buildCacheOrderedSkillSections } from "./skills-sections.js";

/**
 * The channel skill of a channel that has none of its own (iMessage, Matrix,
 * Google Chat, Zalo): the one rule every channel needs, that narration goes in
 * `[*]` progress notes, which never reach the channel.
 */
const CHANNEL_FALLBACK_SKILL = "channel-other";

export type SkillSections = {
  shared: string;
  roleSpecific: string;
  agentSpecific: string;
  /** Every skill force-loaded into the three sections, by name. */
  forceLoadedNames: string[];
};

export async function buildSkillSections(params: {
  promptConfig: PromptConfig;
  agentId: string;
  sessionKey: string;
  workspaceDir: string;
  promptSource: string;
  gatewayChannel: string | undefined;
  event: { prompt?: unknown; messages?: unknown[] };
  pendingLargeUploads: unknown[];
  /** Whether the agent's profile allows the chat-surface skills; omitted means it does. */
  channelSkills?: boolean;
}): Promise<SkillSections> {
  const { promptConfig, agentId, sessionKey, workspaceDir, promptSource, gatewayChannel, event, pendingLargeUploads } =
    params;
  const skillsVisibility = await resolveSkillVisibility(promptConfig, agentId, sessionKey, workspaceDir);
  // A configured heal-diskspace stays where it is while the disk safeguard is
  // active: removing it then put it back when the disk recovered, moving the
  // cached prompt twice (#867). The safeguard's own copy rides the tail only
  // when no configured one is loaded (see forceLoadedNames).
  const resolveAutoSkill = (name: string) =>
    resolveSkillWithContext(name, {
      sessionKey,
      workspaceDir,
      agentId,
    });

  // Forge session: inject agent-router + forge skills into the
  // force-loaded set so the LLM has the full creation flow and UI
  // mechanics from the first turn, without the user needing to type.
  // agent-router is the entry point (it names the create/manage children
  // to load for the chosen fork); `forge` drives the catalogue panel.
  const forgeSessionActive = isForgeSession(sessionKey);
  if (forgeSessionActive) {
    const forgeSkillNames = ["agent-router", "forge"];
    const alreadyLoaded = new Set(skillsVisibility.forceLoaded.map((s) => s.name));
    for (const name of forgeSkillNames) {
      if (alreadyLoaded.has(name)) {
        continue;
      }
      const resolved = await resolveAutoSkill(name);
      if (resolved) {
        skillsVisibility.forceLoaded.push({
          name,
          content: resolved.content,
          path: resolved.skillFile,
        });
      }
    }
  }

  // Flow-editor session: inject Flowdown routing + authoring skills so
  // the LLM starts in v2 mode from the first turn. `flow-router` comes
  // before `flowdown` so run/test/provider requests do not jump straight
  // into source editing.
  const flowEditorActive = isFlowEditorSession(sessionKey);
  if (flowEditorActive) {
    const flowEditorSkillNames = ["flow-router", "flowdown"];
    const alreadyLoaded = new Set(skillsVisibility.forceLoaded.map((s) => s.name));
    for (const name of flowEditorSkillNames) {
      if (alreadyLoaded.has(name)) {
        continue;
      }
      const resolved = await resolveAutoSkill(name);
      if (resolved) {
        skillsVisibility.forceLoaded.push({
          name,
          content: resolved.content,
          path: resolved.skillFile,
        });
      }
    }
  }

  // Channel skill: auto-force-load `channel-<name>` so the agent knows
  // how to format its reply for the transport this session is bound to
  // (webchat / voice / telegram / slack / ...). Source-of-truth for the
  // mapping prefers the hook's live channel context and falls back to the
  // session key for older callers that do not provide it.
  // A channel whose own skill nobody has written (e.g. `channel-matrix`) loads
  // `channel-other` in its place.
  try {
    // Voice is deliberately excluded from channel-name inference here.
    // Its active-call registry owns the exact lifetime and force-loads
    // channel-voice through resolveSkillVisibility, including webchat
    // sessions that enter and leave a live call without changing keys.
    // Site Assist is a dynamic webchat surface. Presence owns its normal
    // lifetime; the message marker covers the first send racing the UI's
    // fire-and-forget presence attach.
    const currentPromptText = typeof event.prompt === "string" ? event.prompt : getLatestUserText(event.messages);
    const siteAssistActive = hasDynamicSurface(sessionKey, "site-assist") || hasSiteContextMarker(currentPromptText);
    const channelSkillNames: string[] =
      params.channelSkills === false
        ? []
        : promptSource === "webchat"
          ? ["channel-webchat", ...(siteAssistActive ? ["ui-assistant"] : [])]
          : gatewayChannel && gatewayChannel !== "voice-call"
            ? [`channel-${gatewayChannel}`]
            : [];
    const alreadyLoaded = new Set(skillsVisibility.forceLoaded.map((s) => s.name));
    for (const channelSkillName of channelSkillNames) {
      if (alreadyLoaded.has(channelSkillName)) {
        continue;
      }
      let name = channelSkillName;
      let resolved = await resolveAutoSkill(name);
      if (!resolved && promptSource !== "webchat" && !alreadyLoaded.has(CHANNEL_FALLBACK_SKILL)) {
        name = CHANNEL_FALLBACK_SKILL;
        resolved = await resolveAutoSkill(name);
      }
      if (resolved) {
        skillsVisibility.forceLoaded.push({
          name,
          content: resolved.content,
          path: resolved.skillFile,
        });
      }
    }
  } catch (err) {
    console.warn(`[channel-skill] auto-load failed: ${(err as Error).message}`);
  }

  // Large-attachment handler: a big/archive upload just landed in this
  // workspace. Force-load the `attachment` skill so the agent has the
  // decision procedure immediately, without a skills_load round-trip
  // (mirrors the forge / flow-editor / channel injections above).
  if (pendingLargeUploads.length > 0) {
    const alreadyLoaded = new Set(skillsVisibility.forceLoaded.map((s) => s.name));
    if (!alreadyLoaded.has("attachment")) {
      const resolved = await resolveAutoSkill("attachment");
      if (resolved) {
        skillsVisibility.forceLoaded.push({
          name: "attachment",
          content: resolved.content,
          path: resolved.skillFile,
        });
      }
    }
  }

  // The flow-ask-mediator skill is deleted. ask completion no longer
  // routes through a host-LLM PENDING_FLOW_ASKS prompt injection at
  // all — the dispatcher matches real inbound channel messages
  // against pending asks and completes them directly. See
  // private-repo/1p/plans/flowdown-v5/ § 3c.

  console.log(
    `[skills-visibility] agent=${agentId} force=${skillsVisibility.forceLoaded.map((s) => s.name).join(",")} hinted=${skillsVisibility.hinted.map((s) => s.name).join(",")} discoverable=${skillsVisibility.discoverable.length}`,
  );
  const orderedSkills = buildCacheOrderedSkillSections(skillsVisibility, workspaceDir);
  return {
    shared: orderedSkills.shared,
    roleSpecific: orderedSkills.roleSpecific,
    agentSpecific: orderedSkills.agentSpecific,
    forceLoadedNames: skillsVisibility.forceLoaded.map((skill) => skill.name),
  };
}

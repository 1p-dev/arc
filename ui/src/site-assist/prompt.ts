// ---------------------------------------------------------------------------
// Site Assist -- system-prompt block builder
// ---------------------------------------------------------------------------
//
// Builds the "Site context" block attached (via extraSystemPrompt) to every
// message sent from the assist panel. Built from the active definition at
// send time so it is never stale: the operator can navigate freely with the
// panel open and the agent sees wherever they are NOW on the next message.

import type { SiteAssistDefinition } from "./schema";
import type { SiteAssistTurnSnapshot } from "./SiteAssistContext";

// Behavioural guidance lives in the `ui-assistant` platform skill, which the
// gateway force-loads for every webchat session (plugin prompt-builder). The
// block below carries the data plus a compact behaviour line as deploy-skew
// insurance (the UI can ship ahead of the plugin).

const COVERAGE_DESCRIPTIONS: Record<SiteAssistDefinition["coverage"]["level"], string> = {
  full: "full -- this context plus the listed skills cover the page; answer and act with confidence",
  partial: "partial -- parts of the page are covered; say so when asked about the rest",
  info: "informational -- you can explain this page but it has no dedicated actions wired up",
  generic: "none -- no page-specific coverage; rely on your general platform knowledge and tools",
};

/** Build the Site context block for one assist turn. Take the snapshot with
 *  takeSiteAssistTurn() (SiteAssistContext) -- it captures the definition,
 *  live path, and moved-since-last-turn state exactly once per send. */
export function buildSiteContextPrompt(turn: SiteAssistTurnSnapshot): string {
  const { def, path, markers, movedFrom } = turn;
  const lines: string[] = [
    "## Site context",
    "",
    "The operator has the site assistant panel open in the Easy web UI. Treat their message as being " +
      "about the surface below unless they clearly mean something else. Pages update live from gateway " +
      "events, so changes you make with tools appear on the operator's screen immediately.",
    "",
    `Operator location: ${path}`,
  ];
  if (markers.length) lines.push(`On-screen surface markers: ${markers.join(" › ")}`);
  lines.push(
    "These location fields are authoritative -- you CAN tell where the operator is, so never say you " +
      "cannot see their screen. The web-ui-pages skill maps UI paths to pages; load it to identify or " +
      "link locations. If a question needs page detail beyond this context, say the page has no assist " +
      "coverage yet and ask the operator to describe what they're looking at.",
    `Current surface: ${def.title} (${def.id})`,
  );
  if (movedFrom) {
    lines.push(
      `The operator has moved since their previous message (they were on: ${movedFrom.title} -- ` +
        `${movedFrom.path}). This message most likely concerns the new surface.`,
    );
  }
  lines.push(`Coverage: ${COVERAGE_DESCRIPTIONS[def.coverage.level]}`);
  if (def.coverage.notes) lines.push(`Coverage notes: ${def.coverage.notes}`);
  lines.push("", def.summary);
  if (def.context) lines.push("", def.context);

  if (def.skills?.length) {
    lines.push(
      "",
      `Surface skills: ${def.skills.join(", ")}. Load each of them with your skill tools before ` +
        "answering questions about this surface -- they hold its processes, events, and equivalent tools.",
    );
  }

  return lines.join("\n");
}

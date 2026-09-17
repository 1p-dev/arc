import { BadgeCheck, Bot, CircleDollarSign, Code2, Star, TriangleAlert } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

// Capability / usage markers shown on model rows (routing chains, rule rows,
// pickers). One uniform pill shape, colour-coded by meaning. All are
// click-for-info buttons (popover), not hover-only tooltips.
//
// The MASTER signal is `agentic`: every curated model carries it explicitly
// (native or limited) so nothing has to be inferred from a blank.
//  - Agentic (green)      -- can drive autonomous tool-using workloads.
//  - Not Agentic (red)    -- specialised/weak; warned here and in chat, and
//                            never chosen as an implicit routing default.
// Role tags say what a narrower model is FOR; usage is relative token cost.

export const AGENTIC_INFO =
  "Can drive autonomous, tool-using workloads — plan, call tools, loop and self-correct over a long horizon.";

export const NOT_AGENTIC_INFO =
  "This model may not be able to perform advanced agentic tasks (driving tools in a loop). It is for specialised or limited, single-shot tasks only.";

export const RECOMMENDED_INFO =
  "The provider's recommended default. When no model is specified, routing picks this one first.";

export const SUBSCRIPTION_INFO =
  "Included in a subscription you've connected (Claude/ChatGPT/X Premium plan or Ollama Cloud) — using it costs no extra per-token API money, only plan quota. Prefer subscription models in routing; per-token API models cost real dollars per message.";

/**
 * Role tags: a model's curated `native` capability grades become tags, so the
 * pickers signal what each model IS FOR. Coding/vision/etc. flag a
 * specialisation; `tool-use: native` flags a tool-calling standout.
 */
const ROLE_TAGS: Record<string, { label: string; className: string; info: string }> = {
  coding: {
    label: "Coding",
    className: "bg-blue-600/10 text-blue-600 dark:text-blue-400 hover:bg-blue-600/20",
    info: "Specialised for coding and software-engineering tasks.",
  },
  "tool-use": {
    label: "Tools",
    className: "bg-teal-600/10 text-teal-600 dark:text-teal-400 hover:bg-teal-600/20",
    info: "A tool-calling standout — strong at calling tools accurately and quickly.",
  },
  vision: {
    label: "Vision",
    className: "bg-pink-600/10 text-pink-600 dark:text-pink-400 hover:bg-pink-600/20",
    info: "Strong at image understanding (vision / OCR / diagrams).",
  },
  chat: {
    label: "Chat",
    className: "bg-violet-600/10 text-violet-600 dark:text-violet-400 hover:bg-violet-600/20",
    info: "A strong fit for conversational chat.",
  },
  passthrough: {
    label: "Passthrough",
    className: "bg-cyan-600/10 text-cyan-600 dark:text-cyan-400 hover:bg-cyan-600/20",
    info: "Good for raw passthrough completions (e.g. Fold search) where speed and cost beat depth.",
  },
  translate: {
    label: "Translate",
    className: "bg-indigo-600/10 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-600/20",
    info: "Specialised for translation and multilingual work.",
  },
  image: {
    label: "Image",
    className: "bg-fuchsia-600/10 text-fuchsia-600 dark:text-fuchsia-400 hover:bg-fuchsia-600/20",
    info: "An image-generation model. It creates and edits images; it does not chat and cannot drive agent loops.",
  },
  judgement: {
    label: "Judgement",
    className: "bg-emerald-600/10 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-600/20",
    info: "A judgement model. It answers narrow typed questions about a piece of text with probabilities, for the judge tool and for flows; it writes no text, does not chat and cannot drive agent loops.",
  },
};

const USAGE_INFO: Record<string, string> = {
  low: "Light on your budget: comparatively few tokens' worth of cost or subscription quota, for this provider.",
  average: "Typical cost for this provider — a balanced default.",
  high: "Heavy on your budget: burns cost or subscription quota much faster than its siblings. Use deliberately.",
};

const USAGE_LABEL: Record<string, string> = {
  low: "Low usage",
  average: "Average usage",
  high: "High usage",
};

type Capabilities = Record<string, "native" | "limited" | "unsupported"> | undefined;

function stop(e: React.SyntheticEvent) {
  e.stopPropagation();
}

function BadgeWithInfo(props: {
  className: string;
  icon?: React.ReactNode;
  label: string;
  info: string;
  /** When set, clicking the badge calls this (e.g. open the model info
   *  modal) instead of the badge's own mini popover. */
  onActivate?: () => void;
}) {
  const pill = (
    <button
      type="button"
      onClick={(e) => {
        stop(e);
        props.onActivate?.();
      }}
      onMouseDown={stop}
      draggable={false}
      className={`shrink-0 inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${props.className}`}
      title={`${props.label} — click for details`}
    >
      {props.icon}
      {props.label}
    </button>
  );
  if (props.onActivate) {
    return pill;
  }
  return (
    <Popover>
      <PopoverTrigger asChild>{pill}</PopoverTrigger>
      <PopoverContent side="top" align="end" className="w-72 p-3" onClick={stop}>
        <p className="text-xs leading-relaxed text-foreground">{props.info}</p>
      </PopoverContent>
    </Popover>
  );
}

/**
 * Markers for a model's curated flags. `recommended` is opt-in per surface
 * (the chat picker draws its own Recommended badge, so it passes it here as
 * undefined). Agentic is always shown when graded.
 */
/**
 * True when the model's flags include a WARNING (currently: non-agentic).
 * Surfaces use it to escalate adjacent affordances (e.g. a red info button).
 */
export function hasWarningCapability(capabilities: Capabilities): boolean {
  return capabilities?.agentic === "limited" || capabilities?.agentic === "unsupported";
}

export function ModelCapabilityBadges({
  capabilities,
  tokenUsage,
  recommended,
  subscription,
  onBadgeClick,
}: {
  capabilities: Capabilities;
  tokenUsage?: "low" | "average" | "high";
  recommended?: boolean;
  /** Served under a connected subscription plan -- no per-token API cost. */
  subscription?: boolean;
  /** When set, clicking ANY badge opens the caller's model info surface
   *  instead of the badge's own mini popover. */
  onBadgeClick?: () => void;
}) {
  const agentic = capabilities?.agentic;
  return (
    <>
      {recommended && (
        <BadgeWithInfo
          className="bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--status-done))] hover:bg-[hsl(var(--status-done)/0.2)]"
          icon={<Star className="w-3 h-3" strokeWidth={2} />}
          label="Recommended"
          info={RECOMMENDED_INFO}
          onActivate={onBadgeClick}
        />
      )}
      {subscription && (
        <BadgeWithInfo
          className="bg-emerald-600/12 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-600/20"
          icon={<BadgeCheck className="w-3 h-3" strokeWidth={2} />}
          label="Subscription"
          info={SUBSCRIPTION_INFO}
          onActivate={onBadgeClick}
        />
      )}
      {agentic === "native" && (
        <BadgeWithInfo
          className="bg-emerald-600/12 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-600/20"
          icon={<Bot className="w-3 h-3" strokeWidth={2} />}
          label="Agentic"
          info={AGENTIC_INFO}
          onActivate={onBadgeClick}
        />
      )}
      {(agentic === "limited" || agentic === "unsupported") && (
        <BadgeWithInfo
          className="bg-red-600/12 text-red-700 dark:text-red-400 hover:bg-red-600/20"
          icon={<TriangleAlert className="w-3 h-3" strokeWidth={2} />}
          label="Not Agentic"
          info={NOT_AGENTIC_INFO}
          onActivate={onBadgeClick}
        />
      )}
      {Object.entries(ROLE_TAGS).map(([role, tag]) => {
        if (capabilities?.[role] !== "native") {
          return null;
        }
        // The "Agentic" badge already implies general coding competence, so the
        // "Coding" tag is reserved for narrow (non-agentic) coding specialists.
        // Flagship generalists graded `coding` to feed the coding capability
        // route shouldn't carry a redundant tag (see curated-models.ts).
        if (role === "coding" && capabilities?.agentic === "native") {
          return null;
        }
        return (
          <BadgeWithInfo
            key={role}
            className={tag.className}
            icon={role === "coding" ? <Code2 className="w-3 h-3" strokeWidth={2} /> : undefined}
            label={tag.label}
            info={tag.info}
            onActivate={onBadgeClick}
          />
        );
      })}
      {tokenUsage && (
        <BadgeWithInfo
          className={
            tokenUsage === "low"
              ? "bg-emerald-600/10 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-600/20"
              : tokenUsage === "high"
                ? "bg-amber-500/15 text-amber-600 dark:text-amber-400 hover:bg-amber-500/25"
                : "bg-muted text-muted-foreground hover:bg-muted/80"
          }
          icon={<CircleDollarSign className="w-3 h-3" strokeWidth={2} />}
          label={USAGE_LABEL[tokenUsage] ?? tokenUsage}
          info={USAGE_INFO[tokenUsage] ?? ""}
          onActivate={onBadgeClick}
        />
      )}
    </>
  );
}

/**
 * Static (non-interactive) pill row for tight surfaces like the chat input
 * dropdown, where nested popovers would fight the menu: same colours and
 * labels as ModelCapabilityBadges, hover-title info only -- the row's Info
 * button opens the full ModelInfoModal for the click-through detail.
 */
export function ModelCapabilityPills({
  capabilities,
  tokenUsage,
  subscription,
  active,
}: {
  capabilities: Capabilities;
  tokenUsage?: "low" | "average" | "high";
  /** Served under a connected subscription plan -- no per-token API cost. */
  subscription?: boolean;
  /** Row is highlighted (dark background) -- raise pill contrast. */
  active?: boolean;
}) {
  const pill = (key: string, label: string, className: string, info: string) => (
    <span
      key={key}
      title={info}
      className={`shrink-0 inline-flex items-center px-1.5 py-px rounded-md text-[10px] font-medium ${className} ${active ? "ring-1 ring-white/20" : ""}`}
    >
      {label}
    </span>
  );
  const out: React.ReactNode[] = [];
  if (subscription)
    out.push(pill("subscription", "Sub", "bg-emerald-600/15 text-emerald-700 dark:text-emerald-400", SUBSCRIPTION_INFO));
  const agentic = capabilities?.agentic;
  if (agentic === "native")
    out.push(pill("agentic", "Agentic", "bg-emerald-600/15 text-emerald-700 dark:text-emerald-400", AGENTIC_INFO));
  if (agentic === "limited" || agentic === "unsupported")
    out.push(pill("not-agentic", "Not Agentic", "bg-red-600/12 text-red-700 dark:text-red-400", NOT_AGENTIC_INFO));
  for (const [role, tag] of Object.entries(ROLE_TAGS)) {
    if (capabilities?.[role] !== "native") continue;
    // Coding tag is for narrow specialists; agentic generalists graded for the
    // coding route don't get a redundant pill (see ModelCapabilityBadges above).
    if (role === "coding" && agentic === "native") continue;
    out.push(pill(role, tag.label, tag.className, tag.info));
  }
  if (tokenUsage)
    out.push(
      pill(
        "usage",
        USAGE_LABEL[tokenUsage] ?? tokenUsage,
        tokenUsage === "low"
          ? "bg-emerald-600/10 text-emerald-600 dark:text-emerald-400"
          : tokenUsage === "high"
            ? "bg-amber-500/15 text-amber-600 dark:text-amber-400"
            : "bg-muted text-muted-foreground",
        USAGE_INFO[tokenUsage] ?? "",
      ),
    );
  if (out.length === 0) return null;
  return <>{out}</>;
}

/**
 * A plain-text explanation of a model's flags, for the EXPANDED detail in the
 * model picker. Returns one {title, body} line per meaningful flag so the
 * operator (and an agent reading the same data) sees exactly what each tag
 * means -- no inference.
 */
export function describeModelCapabilities(params: {
  capabilities: Capabilities;
  tokenUsage?: "low" | "average" | "high";
  recommended?: boolean;
  subscription?: boolean;
}): { title: string; body: string }[] {
  const out: { title: string; body: string }[] = [];
  if (params.recommended) out.push({ title: "Recommended", body: RECOMMENDED_INFO });
  if (params.subscription) out.push({ title: "Subscription", body: SUBSCRIPTION_INFO });
  const agentic = params.capabilities?.agentic;
  if (agentic === "native") out.push({ title: "Agentic", body: AGENTIC_INFO });
  if (agentic === "limited" || agentic === "unsupported")
    out.push({ title: "Not Agentic", body: NOT_AGENTIC_INFO });
  for (const [role, tag] of Object.entries(ROLE_TAGS)) {
    if (params.capabilities?.[role] !== "native") continue;
    if (role === "coding" && agentic === "native") continue;
    out.push({ title: tag.label, body: tag.info });
  }
  if (params.tokenUsage)
    out.push({ title: USAGE_LABEL[params.tokenUsage] ?? "Usage", body: USAGE_INFO[params.tokenUsage] ?? "" });
  return out;
}

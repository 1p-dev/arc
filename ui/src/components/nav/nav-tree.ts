import {
  Inbox as InboxIcon,
  Activity,
  Archive,
  AudioLines,
  BarChart3,
  Bell,
  Bot,
  Brain,
  Briefcase,
  Bug,
  Clock,
  Contact,
  Cpu,
  FileKey2,
  FileText,
  FlaskConical,
  Folder,
  Globe,
  HardDrive,
  KeyRound,
  LayoutDashboard,
  LayoutGrid,
  MessageCircle,
  MessageSquare,
  MonitorSmartphone,
  MoonStar,
  Network,
  Phone,
  Plug,
  PlugZap,
  Route,
  Search,
  Server,
  Share,
  ShieldCheck,
  Sparkles,
  SquareCode,
  TerminalSquare,
  TextSearch,
  Timer,
  UserRound,
  Webhook,
  Workflow,
  Wrench,
} from "lucide-react";
import { CONNECTIONS_PAGE_LABEL } from "@/components/connections/tabs";
import { PROJECT_ROUTE } from "@/lib/project-routes";

/**
 * Both sidebars are the same two-level shape: a list of top-level rows, where a
 * row is either a leaf or a group holding leaves. Nothing nests deeper. The old
 * sidebar's third level (Manage > System > *) is gone -- everything that lived
 * under System or Advanced now lives in the Admin menu.
 *
 * A group with `to` is a link AND a section: Dashboard, whose row navigates
 * and on its own page opens or closes the section, and every Admin group,
 * whose `to` is its hub page (/admin/communications) and whose heading links
 * there while the chevron beside it opens or closes the group. A group without
 * `to` is a pure toggle (Manage).
 *
 * The Admin tree is the one source for the Admin menu, the rail and its quick
 * menus, the hub pages, their routes and the Overview: each section's summary
 * and its most-used pages (`common`) are said here, so none of them can drift
 * from the others (operator, 2026-11-15: a hub page per section, and the
 * Overview as every section's panel).
 */
/**
 * `promptCapture` is the runtime switch `diagnostics.promptCapture`, off by
 * default: the Observe page reads prompt captures and nothing else, so while
 * nothing is captured the page leaves the navigation entirely rather than
 * loading empty (operator, 2026-09-14).
 */
export type NavGate = "projects" | "concreteProject" | "advanced" | "development" | "promptCapture";

export interface NavNode {
  /** Stable identity for accordion state and the `data-sidebar-navigation-*` hooks. */
  key: string;
  label: string;
  icon: typeof MessageSquare;
  to?: string;
  children?: NavNode[];
  gate?: NavGate | readonly NavGate[];
  /** One line on what the page is for: the hub pages' lists, not the menu row. */
  description?: string;
  /**
   * An Admin section's one line on what it holds. Its hub page says it under
   * the title, and the Overview under the section's panel title.
   */
  summary?: string;
  /**
   * One of its section's most-used pages: the section's hub page and the Admin
   * Overview show it as a big tile, in the tree's order, before the list of the
   * rest. Every common page carries `tileLine`.
   */
  common?: true;
  /** The tile's line: shorter than `description`, which a tile has no room for. */
  tileLine?: string;
  /**
   * Words people type for this page that its name and description lack
   * ("machine" for Runtime, "account" for User). The Admin search matches them
   * as it matches the name; nothing shows them.
   */
  keywords?: readonly string[];
  /** Named live count rendered as a pill; resolved by the menu that draws it, not here. */
  badge?: "activeFlowRuns" | "inboxNeedsYou";
  /** Desktop-only rows. The mobile drawer drops these (the bottom bar has them). */
  hideInDrawer?: boolean;
  /**
   * The row is current on its own route only, never on a longer one: Overview
   * (/admin) is the prefix of every Admin path, so a page the tree hides (a
   * gated section's hub, a gated page) would otherwise show Overview as the
   * page the operator is on.
   */
  end?: true;
}

export interface NavGates {
  projects: boolean;
  concreteProject: boolean;
  advanced: boolean;
  development: boolean;
  promptCapture: boolean;
}

/** The Inbox entry's own icon, shared with the mark on chats that wait for the person. */
export const INBOX_ICON = InboxIcon;

export const MAIN_NAV: NavNode[] = [
  { key: "new-chat", to: "/", label: "New chat", icon: MessageSquare, hideInDrawer: true, gate: "concreteProject" },
  // The Inbox page; its badge is the corner's tray icon's (inbox-badge.ts).
  { key: "inbox", to: "/inbox", label: "Inbox", icon: INBOX_ICON, badge: "inboxNeedsYou" },
  // Dashboard is a link and a section: the row opens /dashboard, and its
  // chevron zone holds the pages for work that runs by itself and the agents
  // running now (private-repo/1p/plans/ui-shell/ B65, which folded Automations in here).
  // The Active page left it in B70: the dashboard's own list replaced it.
  {
    key: "dashboard",
    to: "/dashboard",
    label: "Dashboard",
    icon: LayoutDashboard,
    badge: "activeFlowRuns",
    children: [
      { key: "flows", to: "/manage/flows", label: "Flows", icon: Workflow },
      { key: "jobs", to: "/jobs", label: "Jobs", icon: Briefcase },
      { key: "cron", to: "/cron", label: "Scheduled", icon: Clock },
      { key: "active-agents", to: "/manage/active-agents/by-project", label: "Active Agents", icon: Activity },
    ],
  },
  {
    key: "manage",
    label: "Manage",
    icon: Folder,
    children: [
      { key: "agents", to: "/agents", label: "Agents", icon: Bot },
      { key: "teams", to: "/manage/teams", label: "Teams", icon: Network },
      { key: "project", to: PROJECT_ROUTE, label: "Project", icon: Folder, gate: ["projects", "concreteProject"] },
      { key: "memories", to: "/manage/memories", label: "Memories", icon: Brain },
      { key: "workspaces", to: "/workspaces", label: "Files", icon: HardDrive },
      { key: "contacts", to: "/manage/contacts", label: "Contacts", icon: Contact },
      { key: "apps", to: "/apps", label: "Apps", icon: LayoutGrid },
    ],
  },
];

export const ADMIN_NAV: NavNode[] = [
  { key: "admin-overview", to: "/admin", end: true, label: "Overview", description: "The installation's name, runtime and version, then every section with its most-used pages", icon: LayoutDashboard },
  {
    key: "admin-models",
    to: "/admin/ai-providers",
    label: "AI Providers",
    summary: "The AI accounts and pools this installation uses, model routing, and coding harnesses.",
    icon: Bot,
    children: [
      {
        key: "admin-providers",
        to: "/admin/accounts",
        label: "Accounts & Pools",
        description: "Connected AI services, flat account pools, routers, what each account is used for and what can add to a bill",
        keywords: ["accounts", "API key", "sign in", "subscription", "pools", "routers"],
        icon: Plug,
        common: true,
        tileLine: "Connected AI services, pools and routers",
      },
      {
        key: "admin-routing",
        to: "/admin/routing",
        label: "Routing & Models",
        description: "Chat strategy, Advanced Routing rules, Simulate, effort defaults, profiles, and Other Uses (images, vision, decisions, web search, embeddings)",
        keywords: [
          "agent models",
          "models",
          "default",
          "effort",
          "rules",
          "simulate",
          "what decides",
          "profiles",
          "routing profiles",
          "images",
          "image models",
          "vision",
          "pdf",
          "video",
          "decisions",
          "decision models",
          "judgement",
          "web search",
          "embeddings",
          "embedding models",
          "memory models",
        ],
        icon: Route,
        common: true,
        tileLine: "Chat rules, effort, profiles and other model uses",
      },
      {
        key: "admin-voice",
        to: "/admin/voice",
        label: "Voice",
        description: "What each agent sounds like, what happens when you call it, and the services that speak, listen and run calls",
        keywords: ["agent voice", "standard voice", "voice models", "spoken replies", "speech", "transcription", "voice notes", "dictation", "calls", "fast call", "realtime", "microphone", "playback speed"],
        icon: AudioLines,
      },
      {
        key: "admin-harnesses",
        to: "/admin/harnesses",
        label: "Harnesses",
        description: "Coding harnesses (endpoint-routed pools and machine-signed-in Antigravity) and direct LLM Endpoints",
        keywords: ["claude code", "codex", "antigravity", "coding", "limit", "cooling", "cooldown", "resting", "pool", "wait", "fall over", "LLM endpoints", "endpoints", "API", "base URL"],
        icon: SquareCode,
      },
    ],
  },
  {
    key: "admin-connections",
    to: "/admin/communications",
    label: "Communications",
    summary: "How people, apps and phones reach your agents, and how this installation reaches you.",
    icon: MessageCircle,
    children: [
      { key: "admin-agent-connections", to: "/admin/agent-sharing", label: CONNECTIONS_PAGE_LABEL, description: "Everything you share: files shared from a chat, public links to a sandboxed agent, chat invites, join requests to answer, and agents paired with other installations", icon: Share, common: true, tileLine: "What you share, and the requests to answer" },
      { key: "admin-mcp", to: "/admin/mcp", label: "MCP", description: "Connect coding harnesses such as Claude Code to this instance, and let its agents sign in to outside services and their MCP servers", keywords: ["accounts", "connectors"], icon: TerminalSquare },
      { key: "admin-external-connections", to: "/admin/connections", label: "Connections", description: "Accounts, storage and messaging apps your agents can reach: connect, test, route and disconnect", keywords: ["accounts", "messaging", "chat apps", "email", "storage", "WhatsApp", "Slack", "Google"], icon: PlugZap, common: true, tileLine: "Accounts, storage and messaging apps" },
      { key: "admin-phone-lines", to: "/admin/phone-lines", label: "Phone lines", description: "Telephone lines your agents answer and call from, and the calls they have taken", keywords: ["voice", "phone numbers"], icon: Phone, common: true, tileLine: "Lines your agents answer and call from" },
      { key: "admin-webhooks", to: "/admin/webhooks", label: "Webhooks", description: "Inbound webhook endpoints that trigger flows and agents", icon: Webhook },
      { key: "admin-alerts", to: "/admin/alerts", label: "Alerts", description: "Operator alert rules: how and where the platform reaches you", keywords: ["notifications"], icon: Bell },
    ],
  },
  {
    key: "admin-memory",
    to: "/admin/memory",
    label: "Memory",
    summary: "What agents remember and can do: memory upkeep, accounts, skills and indexes.",
    icon: Brain,
    children: [
      { key: "admin-engram", to: "/admin/engram", label: "Engram", description: "Memory Space sleep queue, run history, scheduling, health checks and recovery", icon: MoonStar, common: true, tileLine: "Memory sleep queue, run history and health" },
      {
        key: "admin-memory-accounts",
        to: "/admin/memory/accounts",
        label: "Memory Accounts",
        description: "Connected Fold and Fold Community server accounts, where memories are kept, what leaves the instance and which are used automatically",
        keywords: ["memory", "accounts", "fold", "fold community", "token", "server", "spaces"],
        icon: Plug,
        common: true,
        tileLine: "Connected Fold and Fold Community accounts",
      },
      { key: "admin-skills", to: "/admin/skills", label: "Skills", description: "The catalogue of skills agents can use: browse, search, install", icon: Sparkles, common: true, tileLine: "The catalogue of skills agents can use" },
      { key: "admin-fold", to: "/admin/fold", label: "Fold Community", description: "The open-source Fold this instance runs or connects to: its indexes' health, contents, token usage and controls", icon: Network },
      { key: "admin-chat-meaning", to: "/admin/chat-meaning", label: "Search chats by meaning", description: "Embed chat titles and summaries so agents find chats by meaning: the switch, its progress and the model it is built on", icon: TextSearch },
      { key: "admin-search", to: "/admin/search", label: "Chat Index", description: "Chat cache and full-text index diagnostics, and rebuild controls", icon: Search, gate: "advanced" },
    ],
  },
  {
    key: "admin-security",
    to: "/admin/security",
    label: "Security",
    summary: "Secrets, the keys outside apps use, and the devices allowed in.",
    icon: ShieldCheck,
    children: [
      { key: "admin-vault", to: "/admin/vault", label: "Vault", description: "Encrypted API keys, private keys, passwords, bundles and secure notes", keywords: ["secrets", "credentials"], icon: FileKey2, common: true, tileLine: "Encrypted keys, passwords and secure notes" },
      { key: "admin-api-keys", to: "/admin/api-keys", label: "API keys", description: "The keys external apps use to reach this installation: for its LLM endpoints, and for coding harnesses over MCP", keywords: ["tokens", "access"], icon: KeyRound },
      { key: "admin-devices", to: "/admin/devices", label: "Devices", description: "Paired devices: pair a new one or revoke access", keywords: ["phones", "computers", "browsers"], icon: MonitorSmartphone, common: true, tileLine: "Pair a new device or revoke access" },
    ],
  },
  {
    key: "admin-developer",
    to: "/admin/developer",
    label: "Developer",
    summary: "For looking inside the runtime: its logs, prompt traces and test pages.",
    icon: FlaskConical,
    children: [
      { key: "admin-logs", to: "/admin/logs", label: "System Logs", description: "Live-tailing platform log viewer with filters and time ranges", icon: FileText, gate: "advanced" },
      { key: "admin-observe", to: "/admin/observe", label: "Observe", description: "Read-only LLM trace viewer: prompts, tools loaded and token counts per turn. Debug surface behind diagnostics.promptCapture", icon: Activity, gate: ["development", "promptCapture"] },
      {
        key: "admin-development-testing",
        to: "/admin/development-testing",
        label: "Development Testing",
        description: "Internal test surfaces: the screen's viewport facts and disk-health simulation",
        icon: Bug,
        gate: "development",
      },
      { key: "admin-voice-harness", to: "/admin/voice-harness", label: "Voice Harness", description: "Standalone voice-chat page for voice-only interaction and diagnostics", icon: Phone, gate: "advanced" },
    ],
  },
  {
    key: "admin-instance",
    to: "/admin/installation",
    label: "Installation",
    summary: "This installation itself: its health, runtime, look, spend and backups.",
    keywords: ["machine", "host", "server", "system"],
    icon: Server,
    children: [
      { key: "admin-resources", to: "/admin/resources", label: "Resources", description: "Live machine health: memory, CPU, disk, pressure, browser processes and top processes", keywords: ["machine", "host", "performance"], icon: Cpu, common: true, tileLine: "Live machine health: memory, CPU and disk" },
      { key: "admin-maintenance", to: "/admin/gateway", label: "Runtime", icon: Wrench, description: "The connection and its live status, each part's version, Flush caches and Restart runtime, and the Advanced and Development switches", keywords: ["machine", "host", "server", "gateway", "update"], common: true, tileLine: "Status, versions, Flush caches and Restart runtime" },
      { key: "admin-background-tasks", to: "/admin/background-tasks", label: "Tasks", icon: Timer, description: "The maintenance the runtime does on its own schedule: when each task last ran and how it went, with Pause, Resume and Run now" },
      { key: "admin-site", to: "/admin/branding", label: "Branding", icon: Globe, description: "How this installation looks to everyone: its name, logo and app icon" },
      { key: "admin-user", to: "/admin/user", label: "User", icon: UserRound, description: "Your name and picture as your contact card has them, with the way to the card, and the light or dark theme for this browser", keywords: ["account", "profile", "avatar"] },
      { key: "admin-usage", to: "/admin/usage", label: "Usage", description: "Token and cost usage across providers, agents and sessions: where the spend is going", keywords: ["billing", "money"], icon: BarChart3, common: true, tileLine: "Where the token and cost spend is going" },
      { key: "admin-backups", to: "/admin/backups", label: "Backups", description: "Back up everything, restore a backup, move to another Arc, or export chosen items", keywords: ["migrate", "transfer"], icon: Archive },
    ],
  },
];

function gateAllows(gate: NavGate | readonly NavGate[] | undefined, gates: NavGates): boolean {
  if (!gate) return true;
  if (typeof gate !== "string") return gate.every((entry) => gates[entry]);
  return gates[gate];
}

/**
 * Drop gated-off nodes, then drop any group left with no children. A group is
 * never a destination in its own right, so an empty one is dead weight.
 */
export function filterNavTree(tree: readonly NavNode[], gates: NavGates): NavNode[] {
  const visible: NavNode[] = [];
  for (const node of tree) {
    if (!gateAllows(node.gate, gates)) continue;
    if (!node.children) {
      visible.push(node);
      continue;
    }
    const children = node.children.filter((child) => gateAllows(child.gate, gates));
    if (children.length === 0) continue;
    visible.push({ ...node, children });
  }
  return visible;
}

export function navTreeForPresentation(
  tree: readonly NavNode[],
  presentation: "desktop" | "drawer",
): NavNode[] {
  return presentation === "drawer"
    ? tree.filter((node) => !node.hideInDrawer)
    : [...tree];
}

export function navPathMatches(pathname: string, route: string): boolean {
  return pathname === route || pathname.startsWith(route + "/");
}

/**
 * Every route a node owns, itself and its children. Used to decide whether a
 * group is the current section.
 */
function nodeRoutes(node: NavNode): string[] {
  const routes = node.to ? [node.to] : [];
  for (const child of node.children ?? []) routes.push(...nodeRoutes(child));
  return routes;
}

/**
 * The group the current route sits in, or null at top level. Drives the
 * accordion so the sidebar always shows where you are.
 */
export function openGroupForPath(tree: readonly NavNode[], pathname: string): string | null {
  const active = activeNavRoute(tree, pathname);
  if (!active) return null;
  for (const node of tree) {
    if (!node.children) continue;
    if (nodeRoutes(node).includes(active)) return node.key;
  }
  return null;
}

/**
 * The one route in the tree that the current pathname is on: the LONGEST route
 * that matches it.
 *
 * Longest wins because routes nest. `/admin` is a prefix of every Admin page,
 * so a plain "does the path start with this route" test lights up Overview on
 * every single page. Only the deepest match is where the operator actually is.
 */
export function activeNavRoute(tree: readonly NavNode[], pathname: string): string | null {
  return activeNavNode(tree, pathname)?.to ?? null;
}

/** The node behind `activeNavRoute`, for callers that want its label too. */
export function activeNavNode(tree: readonly NavNode[], pathname: string): NavNode | null {
  let best: NavNode | null = null;
  const visit = (nodes: readonly NavNode[]) => {
    for (const node of nodes) {
      if (node.to && (node.end ? pathname === node.to : navPathMatches(pathname, node.to))) {
        if (!best?.to || node.to.length > best.to.length) best = node;
      }
      if (node.children) visit(node.children);
    }
  };
  visit(tree);
  return best;
}

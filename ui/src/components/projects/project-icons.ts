import {
  Activity,
  Archive,
  BarChart3,
  Bell,
  Bot,
  Brain,
  Briefcase,
  Calculator,
  CalendarClock,
  Contact,
  FileText,
  FlaskConical,
  Folder,
  FolderKanban,
  Globe,
  HardDrive,
  Home,
  Mail,
  MessageCircle,
  MonitorSmartphone,
  Phone,
  Repeat,
  Search,
  Server,
  Sparkles,
  Users,
  Webhook,
  Workflow,
  Wrench,
  Zap,
  type LucideIcon,
} from "lucide-react";

export type ProjectIconOption = {
  name: string;
  label: string;
  keywords: string[];
  icon: LucideIcon;
};

export const DEFAULT_PROJECT_ICON_NAME = "folder-kanban";

export const PROJECT_ICON_OPTIONS: ProjectIconOption[] = [
  {
    name: "folder-kanban",
    label: "Project",
    keywords: ["default", "folder"],
    icon: FolderKanban,
  },
  { name: "home", label: "Home", keywords: ["house"], icon: Home },
  {
    name: "message-circle",
    label: "Messages",
    keywords: ["chat"],
    icon: MessageCircle,
  },
  { name: "bot", label: "Agent", keywords: ["robot", "ai"], icon: Bot },
  {
    name: "briefcase",
    label: "Briefcase",
    keywords: ["work", "business"],
    icon: Briefcase,
  },
  {
    name: "workflow",
    label: "Workflow",
    keywords: ["flow", "automation"],
    icon: Workflow,
  },
  {
    name: "brain",
    label: "Brain",
    keywords: ["memory", "knowledge"],
    icon: Brain,
  },
  {
    name: "hard-drive",
    label: "Storage",
    keywords: ["drive", "workspace"],
    icon: HardDrive,
  },
  {
    name: "contact",
    label: "Contact",
    keywords: ["person", "address book"],
    icon: Contact,
  },
  {
    name: "calendar-clock",
    label: "Schedule",
    keywords: ["calendar", "time"],
    icon: CalendarClock,
  },
  {
    name: "activity",
    label: "Activity",
    keywords: ["pulse", "status"],
    icon: Activity,
  },
  {
    name: "bar-chart",
    label: "Chart",
    keywords: ["metrics", "analytics"],
    icon: BarChart3,
  },
  {
    name: "bell",
    label: "Bell",
    keywords: ["alert", "notification"],
    icon: Bell,
  },
  {
    name: "sparkles",
    label: "Sparkles",
    keywords: ["magic", "creative"],
    icon: Sparkles,
  },
  {
    name: "zap",
    label: "Lightning",
    keywords: ["energy", "fast"],
    icon: Zap,
  },
  {
    name: "wrench",
    label: "Tools",
    keywords: ["build", "settings"],
    icon: Wrench,
  },
  {
    name: "server",
    label: "Server",
    keywords: ["hosting", "system"],
    icon: Server,
  },
  {
    name: "file-text",
    label: "Document",
    keywords: ["file", "text"],
    icon: FileText,
  },
  {
    name: "users",
    label: "Team",
    keywords: ["people", "group"],
    icon: Users,
  },
  {
    name: "webhook",
    label: "Webhook",
    keywords: ["integration", "api"],
    icon: Webhook,
  },
  {
    name: "archive",
    label: "Archive",
    keywords: ["box", "history"],
    icon: Archive,
  },
  {
    name: "flask",
    label: "Experiment",
    keywords: ["lab", "test"],
    icon: FlaskConical,
  },
  {
    name: "monitor",
    label: "Device",
    keywords: ["screen", "computer"],
    icon: MonitorSmartphone,
  },
  { name: "phone", label: "Phone", keywords: ["call", "voice"], icon: Phone },
  { name: "mail", label: "Mail", keywords: ["email", "inbox", "message"], icon: Mail },
  { name: "globe", label: "Globe", keywords: ["web", "website", "internet"], icon: Globe },
  { name: "search", label: "Search", keywords: ["research", "find"], icon: Search },
  { name: "repeat", label: "Repeat", keywords: ["recurring", "schedule", "weekly"], icon: Repeat },
  { name: "folder", label: "Folder", keywords: ["files", "organize", "drive"], icon: Folder },
  { name: "calculator", label: "Calculator", keywords: ["accounts", "tax", "finance", "receipts"], icon: Calculator },
];

const PROJECT_ICON_BY_NAME = new Map(
  PROJECT_ICON_OPTIONS.map((option) => [option.name, option]),
);

export function getProjectIconOption(
  name: string | null | undefined,
): ProjectIconOption {
  return PROJECT_ICON_BY_NAME.get(name ?? "") ?? PROJECT_ICON_OPTIONS[0]!;
}

/**
 * What the Connections page reads from the server, and the plain rules for its
 * forms. Nothing here knows a provider: everything a row or a step shows comes
 * from `connections.catalogue`, so an adapter from an extension draws itself.
 */
export type ConnectionFieldOption = { value: string; label: string; description?: string };

export type ConnectionField = {
  type: string;
  id: string;
  label: string;
  description?: string;
  required?: boolean;
  default?: string;
  options?: ConnectionFieldOption[];
  min?: number;
  max?: number;
  confirmLabel?: string;
  denyLabel?: string;
  placeholder?: string;
  variant?: "shortText" | "longText";
  persist?: {
    name: string;
    title?: string;
    description?: string;
    kind?: string;
    tags?: string[];
    aliases?: string[];
  };
};

export type ConnectionStep = {
  id: string;
  stage: "options" | "credentials";
  form: {
    title: string;
    description?: string;
    fields: ConnectionField[];
    submitLabel?: string;
  };
};

export type ConnectionManifest = {
  id: string;
  label: string;
  description: string;
  setup: { steps: ConnectionStep[] };
  presentation?: {
    group: "accounts" | "storage";
    gives: string[];
    iconUrl?: string;
    termsUrl?: string;
    privacyUrl?: string;
  };
};

export type ConnectedAccount = {
  adapter: string;
  label: string;
  connectionRef: { id: string };
  accountEmail?: string;
  enabled: boolean;
  gives: string[];
  connectedAt?: number;
};

export type SignInReadiness = { ready: true } | { ready: false; reason: string };

/** A messaging app that connects with tokens alone: see `channel-packs.ts` on the server. */
export type ChannelForm = {
  channel: string;
  consoleUrl: string;
  notes: string[];
  secretKeys: Record<string, string>;
  config: Record<string, unknown>;
  step: ConnectionStep;
};

export type Catalogue = { adapters: ConnectionManifest[]; signIn?: SignInReadiness; channelForms?: ChannelForm[] };

export type FieldValue = string | string[] | boolean;
export type FieldValues = Record<string, FieldValue>;

/** The field kinds the page can draw. A step with any other sends the person to the assistant. */
const DRAWN_FIELDS = new Set(["text", "choice", "multi-choice", "confirm", "secret"]);

export function canDrawSteps(steps: ConnectionStep[]): boolean {
  return steps.every((step) => step.form.fields.every((field) => DRAWN_FIELDS.has(field.type)));
}

export function initialValues(steps: ConnectionStep[]): FieldValues {
  const values: FieldValues = {};
  for (const step of steps) {
    for (const field of step.form.fields) {
      if (field.type === "multi-choice") values[field.id] = [];
      else if (field.type === "confirm") values[field.id] = false;
      else values[field.id] = field.default ?? "";
    }
  }
  return values;
}

/** The first thing stopping this step going on, in words for the person, or nothing. */
export function firstProblem(step: ConnectionStep, values: FieldValues): string | null {
  for (const field of step.form.fields) {
    const value = values[field.id];
    if (field.type === "multi-choice") {
      const picked = Array.isArray(value) ? value.length : 0;
      if (field.required && picked === 0) return `Choose at least one: ${field.label}.`;
      if (field.min && picked < field.min) return `Choose at least ${field.min}: ${field.label}.`;
      continue;
    }
    if (field.type === "confirm") continue;
    if (field.required && !(typeof value === "string" && value.trim())) return `${field.label} is needed.`;
  }
  return null;
}

/** What a step sends: every answer but a secret, which goes straight to Vault and never through here. */
export function optionsFrom(steps: ConnectionStep[], values: FieldValues): Record<string, unknown> {
  const options: Record<string, unknown> = {};
  for (const step of steps) {
    for (const field of step.form.fields) {
      if (field.type === "secret") continue;
      const value = values[field.id];
      if (typeof value === "string") {
        if (value.trim()) options[field.id] = value.trim();
      } else if (value !== undefined) {
        options[field.id] = value;
      }
    }
  }
  return options;
}

const GIVES_WORDS: Record<string, string> = {
  email: "email",
  storage: "files",
  calendar: "calendar",
  documents: "documents",
  tasks: "tasks",
};

/** "Email, files and calendar". */
export function givesLine(gives: readonly string[]): string {
  const words = gives.map((give) => GIVES_WORDS[give] ?? give);
  if (words.length === 0) return "";
  const text = words.length === 1 ? words[0] : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Only an https address goes in a link: these come from a server and from extensions. */
export function safeLink(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    return new URL(value).protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}

export function safeIcon(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.startsWith("data:image/") || safeLink(value) ? value : null;
}

/**
 * The Vault name for a client secret. A name already used belongs to a connected
 * account, whose kind differs, so a further account of the same provider takes
 * its own name. A first attempt keeps the plain one, so a retry replaces its
 * own secret and leaves nothing behind.
 */
export function secretName(base: string, existingAccounts: number, now: number = Date.now()): string {
  return existingAccounts === 0 ? base : `${base}-${now.toString(36)}`;
}

export type Requirements = {
  callbackUrl?: unknown;
  consoleUrl?: unknown;
  notes?: unknown;
  scopes?: unknown;
  permissions?: unknown;
  apis?: unknown;
};

export function textList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

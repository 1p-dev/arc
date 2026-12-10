/**
 * What the Connections page reads from the server, and the plain rules for its
 * forms. Nothing here knows a provider: everything a row or a step shows comes
 * from `connections.catalogue`, so an adapter from an extension draws itself.
 */
export type ConnectionFieldOption = {
  value: string;
  label: string;
  description?: string;
  /** Behind "More options": offered, but most people never need it. */
  advanced?: boolean;
};

export type ConnectionField = {
  type: string;
  id: string;
  label: string;
  description?: string;
  required?: boolean;
  default?: string | boolean;
  options?: ConnectionFieldOption[];
  min?: number;
  max?: number;
  confirmLabel?: string;
  denyLabel?: string;
  placeholder?: string;
  /** Behind "More options" on this page. */
  advanced?: boolean;
  /** Asked by the agent in the chat only: the runtime ignores the answer, so this page does not ask. */
  chatOnly?: boolean;
  /** Shown only while another field's answer includes this value. */
  showWhen?: { field: string; includes: string };
  /** What is still to do once connected with this turned on, offered to the assistant. `{account}` is the address. */
  afterConnect?: AfterConnect;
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

export type ConnectionBrokeredOffer =
  | { offered: true; clientId: string; capabilities: string[] }
  | { offered: false; reason: string };

export type ConnectionManifest = {
  id: string;
  label: string;
  description: string;
  brokered?: ConnectionBrokeredOffer;
  setup: { steps: ConnectionStep[] };
  presentation?: {
    group: "accounts" | "storage";
    gives: string[];
    iconUrl?: string;
    termsUrl?: string;
    privacyUrl?: string;
    /** The provider's own name, for "Continue with Google" where the label names a product. */
    brand?: string;
    /** The provider's colour, `#rrggbb`. */
    accent?: string;
    /** A mark per option value, so a choice of products shows the products. */
    optionIcons?: Record<string, string>;
  };
};

export type ConnectedAccount = {
  adapter: string;
  label: string;
  displayName?: string;
  apiTarget?: string;
  access?: "readonly" | "readwrite";
  scopes?: string[];
  revocationConfigured?: boolean;
  clientKind?: "own-app" | "brokered";
  clientAvailable?: boolean;
  grantedCapabilities?: string[];
  connectionRef: { id: string };
  accountEmail?: string;
  enabled: boolean;
  gives: string[];
  connectedAt?: number;
  /** What else signs in with it, such as an email inbox, which a disconnect stops too. */
  usedBy?: Array<{ channel: string; accountId: string; address?: string }>;
};

export type CustomOAuthNormalizedConfig = {
  name: string;
  authorizeUrl: string;
  tokenUrl: string;
  tokenHost: string;
  revocationUrl?: string;
  revocationHost?: string;
  issuer?: string;
  requestedScopes: string[];
  apiHost: string;
  apiPathPrefixes: string[];
  access: "readonly" | "readwrite";
  clientAuthMethod: "body" | "basic";
  extraAuthorizeParams?: Record<string, string>;
};

export type VaultClientOption = {
  id: string;
  title: string;
  kind: string;
  projectId?: string;
  updatedAt: number;
};

export type AfterConnect = { title: string; description: string; assistantPrompt: string };

/** What is left to do after connecting, from the options turned on, with the connected address in each prompt. */
export function afterConnectSteps(steps: ConnectionStep[], values: FieldValues, accountEmail?: string): AfterConnect[] {
  return steps
    .flatMap((step) => step.form.fields)
    .filter((field) => field.afterConnect && field.type === "confirm" && values[field.id] === true && fieldShown(field, values))
    .map((field) => ({
      ...field.afterConnect!,
      assistantPrompt: field.afterConnect!.assistantPrompt.replaceAll("{account}", accountEmail ?? "the account"),
    }));
}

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

export type Catalogue = {
  adapters: ConnectionManifest[];
  signIn?: SignInReadiness;
  channelForms?: ChannelForm[];
  /** This installation's default agent, which a connection made on the page belongs to. */
  ownerAgentId?: string;
};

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
      else if (field.type === "confirm") values[field.id] = typeof field.default === "boolean" ? field.default : false;
      else values[field.id] = typeof field.default === "string" ? field.default : "";
    }
  }
  return values;
}

/** Whether this page shows a field now: never one the chat alone asks, and one tied to another answer only with it. */
export function fieldShown(field: ConnectionField, values: FieldValues): boolean {
  if (field.chatOnly) return false;
  if (!field.showWhen) return true;
  const answer = values[field.showWhen.field];
  return Array.isArray(answer) ? answer.includes(field.showWhen.includes) : answer === field.showWhen.includes;
}

/** The first thing stopping this step going on, in words for the person, or nothing. */
export function firstProblem(step: ConnectionStep, values: FieldValues): string | null {
  for (const field of step.form.fields) {
    if (!fieldShown(field, values)) continue;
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
      // A hidden answer is not sent: Gmail's options turned on, then Gmail unticked, would be refused.
      if (field.type === "secret" || !fieldShown(field, values)) continue;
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

/** Consumer-friendly labels for one-click sign-in capabilities, without technical jargon. */
export function managedCapabilityLabel(adapter: string, capability: string): string {
  if (capability === "email.send") {
    if (adapter === "google-workspace") return "Send Gmail";
    if (adapter === "microsoft-365") return "Send Outlook mail";
    return "Send email";
  }
  if (capability === "calendar") return "Calendar";
  if (capability === "drive.picked") return "Drive files you pick";
  if (capability === "storage") {
    if (adapter === "onedrive") return "OneDrive files";
    if (adapter === "dropbox") return "Dropbox files";
    return "File storage";
  }
  return capability;
}

/** Provider name for the local-removal notice when no sign-in client is loaded. */
export function providerAccountName(adapter: string, fallback: string): string {
  if (adapter === "google-workspace") return "Google";
  if (adapter === "microsoft-365" || adapter === "onedrive") return "Microsoft";
  if (adapter === "dropbox") return "Dropbox";
  return fallback;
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

/** A provider's colour, only when it is a plain `#rrggbb`: it goes into a style. */
export function safeAccent(value: unknown): string | null {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) ? value : null;
}

/** One step to do at the provider, from `requirements.guide`. */
export type GuideStep = {
  title: string;
  body?: string;
  links: Array<{ label: string; url: string }>;
  copy?: { label: string; value: string };
  tip?: string;
};

function plainText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** The provider's steps, keeping only what this page can show safely: https links, plain text. */
export function guideSteps(value: unknown): GuideStep[] {
  if (!Array.isArray(value)) return [];
  const steps: GuideStep[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const raw = entry as Record<string, unknown>;
    const title = plainText(raw.title);
    if (!title) continue;
    const links = (Array.isArray(raw.links) ? raw.links : []).flatMap((link) => {
      const record = (link ?? {}) as Record<string, unknown>;
      const url = safeLink(record.url);
      const label = plainText(record.label);
      return url && label ? [{ label, url }] : [];
    });
    const copyRaw = (raw.copy ?? {}) as Record<string, unknown>;
    const copyLabel = plainText(copyRaw.label);
    const copyValue = plainText(copyRaw.value);
    steps.push({
      title,
      body: plainText(raw.body),
      links,
      copy: copyLabel && copyValue ? { label: copyLabel, value: copyValue } : undefined,
      tip: plainText(raw.tip),
    });
  }
  return steps;
}

/** The steps as plain text, for the person to send to whoever does the provider's part. */
export function guideAsText(providerLabel: string, steps: GuideStep[]): string {
  const lines = [`Setting up ${providerLabel} for Player One:`, ""];
  steps.forEach((step, index) => {
    lines.push(`${index + 1}. ${step.title}`);
    if (step.body) lines.push(`   ${step.body}`);
    for (const link of step.links) lines.push(`   ${link.label}: ${link.url}`);
    if (step.copy) lines.push(`   ${step.copy.label}: ${step.copy.value}`);
    if (step.tip) lines.push(`   (${step.tip})`);
    lines.push("");
  });
  lines.push("Then add the downloaded JSON file on Player One's Connections page, or hand it back privately: it holds a secret.");
  return lines.join("\n");
}

export type Requirements = {
  callbackUrl?: unknown;
  consoleUrl?: unknown;
  notes?: unknown;
  scopes?: unknown;
  permissions?: unknown;
  apis?: unknown;
  guide?: unknown;
  normalized?: CustomOAuthNormalizedConfig;
};

/**
 * Extracts clientId + clientSecret in the browser from pasted/dropped secret text or OAuth
 * client JSON (`{ client_id, client_secret }`, `{ clientId, clientSecret }`, or Google
 * `{ web | installed: { client_id, client_secret } }`) so custom-OAuth captures them
 * together with the owner-confirmed endpoints in a single Vault item.
 */
export function buildCustomOAuthCapturePayload(input: {
  rawSecret: string;
  clientId?: string;
  config: CustomOAuthNormalizedConfig;
}): string {
  const trimmed = input.rawSecret.trim();
  if (!trimmed) {
    throw new Error("Client secret or OAuth client JSON is required.");
  }
  let extractedId: string | undefined;
  let extractedSecret: string | undefined;
  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      throw new Error("Client JSON could not be parsed.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Client JSON must be an object.");
    }
    const record = parsed as Record<string, unknown>;
    const readStr = (val: unknown) => (typeof val === "string" && val.trim() ? val.trim() : undefined);
    extractedId = readStr(record.clientId ?? record.client_id);
    extractedSecret = readStr(record.clientSecret ?? record.client_secret); // secret-scan-ok: browser-side capture parser
    if (!extractedId && !extractedSecret) {
      for (const key of ["web", "installed"] as const) {
        const wrapped = record[key];
        if (wrapped && typeof wrapped === "object" && !Array.isArray(wrapped)) {
          const inner = wrapped as Record<string, unknown>;
          const id = readStr(inner.client_id ?? inner.clientId);
          const secret = readStr(inner.client_secret ?? inner.clientSecret); // secret-scan-ok: browser-side capture parser
          if (id || secret) {
            extractedId = id;
            extractedSecret = secret;
            break;
          }
        }
      }
    }
  } else {
    extractedSecret = trimmed;
  }
  if (!extractedSecret) {
    throw new Error("Client secret is missing from the pasted value or JSON file.");
  }
  const clientId = input.clientId?.trim() || extractedId;
  if (!clientId) {
    throw new Error("Client ID is required when pasting a plain client secret.");
  }
  return JSON.stringify({
    clientId,
    clientSecret: extractedSecret,
    config: input.config,
  });
}

export function textList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

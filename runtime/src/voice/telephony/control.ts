/**
 * A line's control recipe: how to make the provider's live call speak, take
 * an appended message, or hang up. Provider specifics stay with the agent,
 * which stores the recipe on the line at registration; the platform only
 * renders it and posts it. Pure apart from `runPhoneLineControl`, which takes
 * its fetch as a parameter.
 */

/**
 * `say`, `add-message` and `end` drive a live call; `say-and-end` speaks
 * `{{message}}` and ends the call after it (Vapi: `say` with
 * `endCallAfterSpoken` true), the exit's last resort when `end` is refused.
 */
export const PHONE_LINE_CONTROL_ACTIONS = ["say", "add-message", "end", "say-and-end"] as const;
export type PhoneLineControlAction = (typeof PHONE_LINE_CONTROL_ACTIONS)[number];

export type PhoneLineControlRecipe = {
  /** URL template. `{{controlUrl}}` and `{{callId}}` are filled from the live call. */
  url: string;
  /** Header templates; the same placeholders apply to values. */
  headers?: Record<string, string>;
  /** One JSON body template per action. Strings inside take `{{message}}`, `{{role}}`, `{{callId}}` and `{{controlUrl}}`. */
  actions: Partial<Record<PhoneLineControlAction, unknown>>;
};

export type ControlTemplateVars = {
  callId: string;
  controlUrl?: string;
  message?: string;
  role?: string;
};

export type RenderedControlRequest = {
  url: string;
  headers: Record<string, string>;
  body: unknown;
};

const PLACEHOLDER_RE = /\{\{\s*([a-zA-Z][a-zA-Z0-9]*)\s*\}\}/g;
const DEFAULT_CONTROL_TIMEOUT_MS = 10_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function isPhoneLineControlAction(value: unknown): value is PhoneLineControlAction {
  return typeof value === "string" && (PHONE_LINE_CONTROL_ACTIONS as readonly string[]).includes(value);
}

/**
 * Validate a recipe supplied by the agent. Undefined for anything that is not
 * `{ url, headers?, actions }` with string header values: a malformed recipe
 * is refused at registration, not discovered mid-call.
 */
export function normalizeControlRecipe(value: unknown): PhoneLineControlRecipe | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const url = typeof value.url === "string" ? value.url.trim() : "";
  if (!url) {
    return undefined;
  }
  let headers: Record<string, string> | undefined;
  if (value.headers !== undefined) {
    if (!isRecord(value.headers)) {
      return undefined;
    }
    headers = {};
    for (const [name, raw] of Object.entries(value.headers)) {
      if (typeof raw !== "string") {
        return undefined;
      }
      headers[name] = raw;
    }
  }
  if (!isRecord(value.actions)) {
    return undefined;
  }
  const actions: Partial<Record<PhoneLineControlAction, unknown>> = {};
  for (const [name, template] of Object.entries(value.actions)) {
    if (!isPhoneLineControlAction(name)) {
      return undefined;
    }
    actions[name] = template;
  }
  return { url, ...(headers ? { headers } : {}), actions };
}

/** The recipe actions a live call can be driven with; the rest are missing from the recipe. */
export function listRecipeActions(recipe: PhoneLineControlRecipe | undefined): PhoneLineControlAction[] {
  if (!recipe) {
    return [];
  }
  return PHONE_LINE_CONTROL_ACTIONS.filter((action) => recipe.actions[action] !== undefined);
}

/**
 * Fill `{{name}}` placeholders in every string of a template. Only the known
 * variables are substituted; anything else is left as written, because it may
 * be the provider's own syntax.
 */
export function renderControlTemplate(template: unknown, vars: ControlTemplateVars): unknown {
  if (typeof template === "string") {
    return template.replace(PLACEHOLDER_RE, (whole, name: string) => {
      const value = (vars as Record<string, string | undefined>)[name];
      return value === undefined ? whole : value;
    });
  }
  if (Array.isArray(template)) {
    return template.map((item) => renderControlTemplate(item, vars));
  }
  if (isRecord(template)) {
    return Object.fromEntries(Object.entries(template).map(([key, item]) => [key, renderControlTemplate(item, vars)]));
  }
  return template;
}

export function renderControlRequest(
  recipe: PhoneLineControlRecipe,
  action: PhoneLineControlAction,
  vars: ControlTemplateVars,
): { ok: true; request: RenderedControlRequest } | { ok: false; error: string } {
  const template = recipe.actions[action];
  if (template === undefined) {
    return { ok: false, error: `The line's control recipe has no "${action}" action.` };
  }
  if ((action === "say" || action === "add-message" || action === "say-and-end") && !vars.message?.trim()) {
    return { ok: false, error: `"${action}" needs a message.` };
  }
  const url = renderControlTemplate(recipe.url, vars) as string;
  if (PLACEHOLDER_RE.test(url)) {
    PLACEHOLDER_RE.lastIndex = 0;
    return {
      ok: false,
      error: url.includes("{{controlUrl}}")
        ? "This call did not report a control URL, so the recipe's URL cannot be completed."
        : `The recipe's URL still carries an unfilled placeholder: ${url}`,
    };
  }
  PLACEHOLDER_RE.lastIndex = 0;
  const headers = Object.fromEntries(
    Object.entries(recipe.headers ?? {}).map(([name, value]) => [name, renderControlTemplate(value, vars) as string]),
  );
  return { ok: true, request: { url, headers, body: renderControlTemplate(template, vars) } };
}

export type PhoneLineControlOutcome =
  | { ok: true; status: number; response: string }
  | { ok: false; error: string; status?: number; response?: string };

/** Post a rendered control request to the provider. Never throws: the outcome says what happened. */
export async function runPhoneLineControl(params: {
  recipe: PhoneLineControlRecipe;
  action: PhoneLineControlAction;
  vars: ControlTemplateVars;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<PhoneLineControlOutcome> {
  const rendered = renderControlRequest(params.recipe, params.action, params.vars);
  if (!rendered.ok) {
    return { ok: false, error: rendered.error };
  }
  const fetchImpl = params.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS);
  try {
    const response = await fetchImpl(rendered.request.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...rendered.request.headers },
      body: JSON.stringify(rendered.request.body),
      signal: controller.signal,
    });
    const text = await response.text().catch(() => "");
    if (!response.ok) {
      return {
        ok: false,
        error: `The provider answered ${response.status} to "${params.action}".`,
        status: response.status,
        response: text.slice(0, 2000),
      };
    }
    return { ok: true, status: response.status, response: text.slice(0, 2000) };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: controller.signal.aborted
        ? `The provider did not answer "${params.action}" within ${params.timeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS} ms.`
        : `Posting "${params.action}" to the provider failed: ${detail}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

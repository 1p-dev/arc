/**
 * A form card from a field list: the `ui_show` arguments of a FormFlow that
 * asks for the fields in order, for the forms the runtime itself owns (a
 * connection adapter's setup step, `connections/types.ts`). The agent shows
 * the card as it is: `ui_show` with these title, components, data and final
 * actions. Composed by hand otherwise, from the `fields` recipe.
 *
 * One component per field, in the catalogue's own prop names:
 *
 *   text         -> TextField      value bound to /answers/<id>, variant shortText
 *   choice       -> ChoicePicker   value bound to /answers/<id> (string), variant mutuallyExclusive
 *   multi-choice -> ChoicePicker   value bound to /answers/<id> (string[]), variant multipleSelection
 *   confirm      -> ConfirmField   value bound to /answers/<id> (boolean, default or null until pressed)
 *   secret       -> VaultField     value bound to /__vault/<id>; `persist` carries the whole
 *                                  "Save permanently" offer, its checkbox label and default included;
 *                                  `variant: "longText"` takes a secret of several lines (a key, a
 *                                  certificate, a credential file) by paste or from a chosen file
 *   key-value    -> KeyValueField  value bound to /answers/<id> (object)
 *
 * The FormFlow carries the `submit` action (a skip raises it too, with
 * `skipped: true` among the values), the labels, `allowSkip`, and
 * `autoSubmit` when the first interaction is the answer (one confirm field,
 * or one choice with no default and no custom answer). The data model seeds
 * `/answers` per field and never `__vault`: a secret exists only in the vault
 * capture. Component ids come from the field's position (`field-0`); the
 * field's own id lives only in the data path, pointer-escaped.
 */

/** The action a form card answers with. */
export const FORM_CARD_ACTION = "submit";

export type FormCardOption = { value: string; label: string; description?: string };

export type FormCardField = {
  type: "text" | "choice" | "multi-choice" | "confirm" | "secret" | "key-value";
  id: string;
  label: string;
  description?: string;
  required?: boolean;
  default?: string | boolean;
  options?: FormCardOption[];
  allowCustom?: boolean;
  min?: number;
  max?: number;
  confirmLabel?: string;
  denyLabel?: string;
  keys?: string[];
  allowCustomKeys?: boolean;
  placeholder?: string;
  /** Shown on the Connections page only while another field's answer includes this value; omitted from chat cards, which have no conditional fields. */
  showWhen?: { field: string; includes: string };
  /** A secret's shape: `longText` for one of several lines, taken by paste or from a file (the canon's VaultField.variant). */
  variant?: "shortText" | "longText";
  disablePasswordManager?: boolean;
  persist?: {
    name: string;
    label?: string;
    default?: boolean;
    title?: string;
    description?: string;
    kind?: string;
    tags?: string[];
    aliases?: string[];
  };
};

export type FormCardSource = {
  title: string;
  description?: string;
  fields: FormCardField[];
  skippable?: boolean;
  submitLabel?: string;
};

/** What `ui_show` takes: the card, ready to show. */
export type FormCard = {
  title: string;
  summary?: string;
  components: Array<{ id: string; component: string; [prop: string]: unknown }>;
  data: { answers: Record<string, unknown> };
  finalActions: string[];
};

const DEFAULT_CONFIRM_LABEL = "Yes";
const DEFAULT_DENY_LABEL = "No";

/** A JSON Pointer (RFC 6901) from its segments. */
function pointer(...segments: string[]): string {
  return `/${segments.map((segment) => segment.replace(/~/g, "~0").replace(/\//g, "~1")).join("/")}`;
}

function put(props: Record<string, unknown>, name: string, value: unknown): void {
  if (value !== undefined) {
    props[name] = value;
  }
}

/** The answer a field starts with; a secret has none. */
function initialAnswer(field: FormCardField): unknown {
  switch (field.type) {
    case "text":
    case "choice":
      return typeof field.default === "string" ? field.default : "";
    case "multi-choice":
      return [];
    case "confirm":
      return typeof field.default === "boolean" ? field.default : null;
    case "key-value":
      return {};
    case "secret":
      return undefined;
  }
}

/** Fields a chat card draws: conditional (`showWhen`) fields are left out because chat cards have no conditional field visibility. */
function cardFields(fields: readonly FormCardField[]): FormCardField[] {
  return fields.filter((field) => !field.showWhen);
}

/** Submit is hidden when the click itself is the answer: a lone confirm with no default, or a lone choice with no default and no custom answer. */
export function formAutoSubmits(fields: readonly FormCardField[]): boolean {
  const shown = cardFields(fields);
  if (shown.length !== 1) {
    return false;
  }
  const [field] = shown;
  return (
    (field.type === "confirm" && field.default === undefined) ||
    (field.type === "choice" && !field.allowCustom && !field.default)
  );
}

function fieldComponent(index: number, field: FormCardField): FormCard["components"][number] {
  const props: Record<string, unknown> = { label: field.label };
  put(props, "description", field.description);
  if (field.required === true) {
    props.required = true;
  }
  const answer = { path: pointer("answers", field.id) };
  const options = () =>
    (field.options ?? []).map((option) => ({
      label: option.label,
      value: option.value,
      ...(option.description !== undefined ? { description: option.description } : {}),
    }));
  const id = `field-${index}`;
  switch (field.type) {
    case "text":
      put(props, "placeholder", field.placeholder);
      return { id, component: "TextField", ...props, variant: "shortText", value: answer };
    case "choice":
    case "multi-choice":
      props.options = options();
      props.variant = field.type === "choice" ? "mutuallyExclusive" : "multipleSelection";
      if (field.allowCustom === true) {
        props.allowCustom = true;
      }
      if (field.type === "multi-choice") {
        put(props, "min", field.min);
        put(props, "max", field.max);
      }
      return { id, component: "ChoicePicker", ...props, value: answer };
    case "confirm":
      return {
        id,
        component: "ConfirmField",
        ...props,
        confirmLabel: field.confirmLabel ?? DEFAULT_CONFIRM_LABEL,
        denyLabel: field.denyLabel ?? DEFAULT_DENY_LABEL,
        value: answer,
      };
    case "secret": {
      put(props, "placeholder", field.placeholder);
      put(props, "variant", field.variant);
      props.disablePasswordManager = field.disablePasswordManager !== false;
      if (field.persist) {
        // What the vault stores the capture under, the checkbox's label and whether it starts ticked; the
        // searchable title and description fall back to the field's.
        const persist: Record<string, unknown> = {
          name: field.persist.name,
          title: field.persist.title ?? field.label,
        };
        put(persist, "description", field.persist.description ?? field.description);
        put(persist, "kind", field.persist.kind);
        put(persist, "tags", field.persist.tags);
        put(persist, "aliases", field.persist.aliases);
        put(persist, "label", field.persist.label);
        put(persist, "default", field.persist.default);
        props.persist = persist;
      }
      return { id, component: "VaultField", ...props, value: { path: pointer("__vault", field.id) } };
    }
    case "key-value":
      put(props, "keys", field.keys);
      props.allowCustomKeys = field.allowCustomKeys !== false;
      put(props, "placeholder", field.placeholder);
      return { id, component: "KeyValueField", ...props, value: answer };
  }
}

/** The form as a card `ui_show` shows as it is. */
export function formCard(form: FormCardSource): FormCard {
  const shown = cardFields(form.fields);
  const fields = shown.map((field, index) => fieldComponent(index, field));
  const root: FormCard["components"][number] = {
    id: "root",
    component: "FormFlow",
    action: { event: { name: FORM_CARD_ACTION } },
    children: fields.map((field) => field.id),
    title: form.title,
    ...(form.description !== undefined ? { description: form.description } : {}),
    submitLabel: form.submitLabel ?? "Submit",
    allowSkip: form.skippable !== false,
    ...(formAutoSubmits(shown) ? { autoSubmit: true } : {}),
  };
  const answers: Record<string, unknown> = {};
  for (const field of shown) {
    const answer = initialAnswer(field);
    if (answer !== undefined) {
      answers[field.id] = answer;
    }
  }
  return { title: form.title, components: [root, ...fields], data: { answers }, finalActions: [FORM_CARD_ACTION] };
}

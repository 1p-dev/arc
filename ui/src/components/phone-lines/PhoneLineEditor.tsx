// The editor for a phone line's mutable settings, over phoneLine.update: the
// name, where callers' words go, the line's numbers, the operator's numbers,
// the number rules, the flush token and the control recipe. The key, the
// webhook secret, the agent and the provider stay as they are; the runtime
// refuses those, and the dialog says so. Only the fields that changed are
// sent, in the runtime's own shapes (lib/phone-lines.ts buildPhoneLineUpdate),
// and a refusal is shown in the runtime's own words beside the form.

import { useId, useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Textarea } from "@/components/ui/textarea";
import { useGateway } from "@/gateway/hooks";
import {
  buildPhoneLineUpdate,
  describeCallerChats,
  draftFromPhoneLine,
  PHONE_LINE_UPDATE_METHOD,
  phoneLineLabel,
  readPhoneLine,
  type PhoneLineDraft,
  type PhoneLineDraftField,
  type PhoneLineSummary,
} from "@/lib/phone-lines";
import { cn } from "@/lib/utils";
import { Notice, NoticeText } from "@/components/ui/notice";

export const EDITOR_NOTHING_CHANGED_MESSAGE = "Nothing changed.";
export const EDITOR_FIXED_MESSAGE =
  "The key, the webhook secret, the agent and the provider stay as they are: to change those, remove the line and ask your agent to register it again.";
const EDITOR_FAILED_MESSAGE = "The line could not be updated.";

export type PhoneLineEditorProps = {
  line: PhoneLineSummary;
  onClose: () => void;
  onSaved: (line: PhoneLineSummary) => void;
};

const FIELD_HELP: Record<PhoneLineDraftField, string> = {
  name: "A label for the line; leave it empty to show the line id.",
  callerChats: "Where a caller's words go when no number rule names a chat.",
  numbers: "The line's own numbers, one per line, with the country code (+44 20 7946 0000).",
  operatorNumbers:
    "Your own numbers, one per line. A call from one of them joins the agent's main chat with your authority, trusted by caller ID alone.",
  bindings: "One rule per line: the number, a space, then main, per-call or one of the agent's session keys.",
  flushToken: "The provider's cue to speak buffered text at once (Vapi: <flush />). Leave empty for a provider without one.",
  control: "The provider's control recipe as JSON, with url, headers and the say, add-message and end actions. Empty removes it.",
};

export function PhoneLineEditor({ line, onClose, onSaved }: PhoneLineEditorProps) {
  const gateway = useGateway();
  const baseId = useId();
  const [draft, setDraft] = useState<PhoneLineDraft>(() => draftFromPhoneLine(line));
  const [errors, setErrors] = useState<Partial<Record<PhoneLineDraftField, string>>>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const set = <K extends PhoneLineDraftField>(field: K, value: PhoneLineDraft[K]) => {
    setDraft((previous) => ({ ...previous, [field]: value }));
    setErrors((previous) => (previous[field] ? { ...previous, [field]: undefined } : previous));
  };

  const fieldId = (field: PhoneLineDraftField) => `${baseId}-${field}`;
  const describedBy = (field: PhoneLineDraftField) =>
    [`${fieldId(field)}-help`, errors[field] ? `${fieldId(field)}-error` : null].filter(Boolean).join(" ");

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const { patch, errors: fieldErrors } = buildPhoneLineUpdate(line, draft);
    if (Object.keys(fieldErrors).length > 0) {
      setErrors(fieldErrors);
      return;
    }
    if (Object.keys(patch).length === 0) {
      toast.message(EDITOR_NOTHING_CHANGED_MESSAGE);
      onClose();
      return;
    }
    setSaving(true);
    setServerError(null);
    try {
      const response = await gateway.request(PHONE_LINE_UPDATE_METHOD, { lineId: line.lineId, ...patch });
      if (!response?.ok) {
        setServerError(response?.error?.message ?? EDITOR_FAILED_MESSAGE);
        return;
      }
      const saved = readPhoneLine(response.payload) ?? line;
      toast.success(`${phoneLineLabel(saved)} updated`);
      onSaved(saved);
    } catch (error) {
      setServerError(error instanceof Error && error.message ? error.message : EDITOR_FAILED_MESSAGE);
    } finally {
      setSaving(false);
    }
  };

  const renderError = (field: PhoneLineDraftField) =>
    errors[field] ? (
      <p id={`${fieldId(field)}-error`} role="alert" className="text-xs text-destructive">
        {errors[field]}
      </p>
    ) : null;

  const help = (field: PhoneLineDraftField) => (
    <p id={`${fieldId(field)}-help`} className="text-xs text-muted-foreground">
      {FIELD_HELP[field]}
    </p>
  );

  const textArea = (field: Exclude<PhoneLineDraftField, "callerChats">, label: string, extra?: string) => (
    <div className="space-y-1.5">
      <Label htmlFor={fieldId(field)} className="text-xs">
        {label}
      </Label>
      <Textarea
        id={fieldId(field)}
        value={draft[field]}
        onChange={(event) => set(field, event.target.value)}
        aria-describedby={describedBy(field)}
        aria-invalid={errors[field] ? true : undefined}
        rows={field === "control" ? 8 : 3}
        spellCheck={false}
        className={cn("min-h-0 text-sm", extra, errors[field] && "border-destructive")}
      />
      {help(field)}
      {renderError(field)}
    </div>
  );

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-w-xl" data-phone-line-editor={line.lineId}>
        <form onSubmit={(event) => void submit(event)} className="space-y-4" noValidate>
          <DialogHeader>
            <DialogTitle>Edit {phoneLineLabel(line)}</DialogTitle>
            <DialogDescription>{EDITOR_FIXED_MESSAGE}</DialogDescription>
          </DialogHeader>

          <div className="max-h-[60dvh] space-y-4 overflow-y-auto pr-1">
            <div className="space-y-1.5">
              <Label htmlFor={fieldId("name")} className="text-xs">
                Name
              </Label>
              <Input
                id={fieldId("name")}
                value={draft.name}
                onChange={(event) => set("name", event.target.value)}
                aria-describedby={describedBy("name")}
                className="h-9 text-sm"
              />
              {help("name")}
            </div>

            <fieldset className="space-y-1.5">
              <legend className="text-xs font-medium leading-none">Callers&rsquo; chats</legend>
              <RadioGroup
                value={draft.callerChats}
                onValueChange={(value) => set("callerChats", value === "per-call" ? "per-call" : "per-caller")}
                aria-describedby={describedBy("callerChats")}
                className="gap-1.5 pt-1"
              >
                {(["per-caller", "per-call"] as const).map((policy) => (
                  <div key={policy} className="flex items-center gap-2">
                    <RadioGroupItem value={policy} id={`${fieldId("callerChats")}-${policy}`} />
                    <Label htmlFor={`${fieldId("callerChats")}-${policy}`} className="text-sm font-normal">
                      {describeCallerChats(policy)}
                    </Label>
                  </div>
                ))}
              </RadioGroup>
              {help("callerChats")}
            </fieldset>

            {textArea("numbers", "Line numbers", "font-mono")}
            {textArea("operatorNumbers", "Operator numbers", "font-mono")}
            {textArea("bindings", "Number rules", "font-mono")}

            <div className="space-y-1.5">
              <Label htmlFor={fieldId("flushToken")} className="text-xs">
                Flush token
              </Label>
              <Input
                id={fieldId("flushToken")}
                value={draft.flushToken}
                onChange={(event) => set("flushToken", event.target.value)}
                aria-describedby={describedBy("flushToken")}
                spellCheck={false}
                className="h-9 font-mono text-sm"
              />
              {help("flushToken")}
            </div>

            {textArea("control", "Control recipe (JSON)", "font-mono text-xs")}
          </div>

          {/* Stable region: the runtime's refusal lands here, in its own words. */}
          <div role="alert" aria-live="polite" className={cn(serverError ? "block" : "hidden")}>
            {serverError && (
              <Notice tone="danger" accent>
                <NoticeText>{serverError}</NoticeText>
              </Notice>
            )}
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              {saving && <Loader2 aria-hidden="true" className="animate-spin" />}
              {saving ? "Saving…" : "Save changes"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export default PhoneLineEditor;

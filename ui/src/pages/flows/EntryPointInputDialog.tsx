/**
 * The prompt a flow with declared Entry Point inputs gets instead of a
 * one-click Run (#583).
 *
 * Before #582 an Entry Point flow started with `input: {}` produced a green run
 * that did nothing. #582 made that a visible refusal, which is right, and left
 * the UI asking for a start it could not honour. This asks for the values the
 * build declares.
 *
 * A flow with no Entry Point never sees this: the caller keeps its one-click
 * Run, because most flows have none and a dialog in front of them would be a
 * worse experience than the bug.
 */

import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { coerceEntryPointInput, type EntryPointField } from "./entry-point-input";
import { Notice, NoticeText } from "@/components/ui/notice";

export type EntryPointInputDialogProps = {
  open: boolean;
  flowName: string;
  fields: EntryPointField[];
  /** The build's declared schema. Handed to the shared rule (#584) so the
   *  dialog refuses exactly what `flow.runs.start` would refuse, in the same
   *  words, without a round trip. */
  schema?: unknown;
  busy?: boolean;
  /** The runtime's own refusal, shown verbatim: it names the failing fields,
   *  and paraphrasing it would lose the part that tells someone what to fix. */
  refusal?: string | null;
  onCancel: () => void;
  onSubmit: (input: Record<string, unknown>) => void;
};

export function EntryPointInputDialog({
  open,
  flowName,
  fields,
  schema,
  busy,
  refusal,
  onCancel,
  onSubmit,
}: EntryPointInputDialogProps) {
  const [values, setValues] = useState<Record<string, string | boolean>>({});
  const [errors, setErrors] = useState<string[]>([]);
  const title = useMemo(() => `Run ${flowName}`, [flowName]);

  const submit = () => {
    const result = coerceEntryPointInput(fields, values, schema);
    if (result.ok === false) {
      setErrors(result.errors);
      return;
    }
    setErrors([]);
    onSubmit(result.input);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onCancel(); }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            This flow declares inputs. Fill them in and the run starts with these values.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4 py-2">
          {fields.map((field) => {
            const id = `entry-point-${field.name}`;
            return (
              <div key={field.name} className="flex flex-col gap-1.5">
                <Label htmlFor={id}>
                  {field.name}
                  {field.required && <span className="ml-1 text-destructive" aria-hidden>*</span>}
                  <span className="ml-2 text-xs font-normal text-muted-foreground">{field.type}</span>
                </Label>
                {field.description && (
                  <p className="text-xs text-muted-foreground">{field.description}</p>
                )}
                {field.options ? (
                  // Unpickable beats validated: #584 found nothing anywhere
                  // enforced `enum`, so a text box here would let a typo reach
                  // a flow that branches on the value.
                  <select
                    id={id}
                    className="h-9 rounded-md border border-input bg-background px-3 py-1 text-sm"
                    value={typeof values[field.name] === "string" ? (values[field.name] as string) : ""}
                    onChange={(e) => setValues((v) => ({ ...v, [field.name]: e.target.value }))}
                  >
                    <option value="">{field.required ? "Choose one…" : "(not set)"}</option>
                    {field.options.map((option) => {
                      const text = typeof option === "string" ? option : JSON.stringify(option);
                      return <option key={text} value={text}>{text}</option>;
                    })}
                  </select>
                ) : field.type === "boolean" ? (
                  <input
                    id={id}
                    type="checkbox"
                    className="size-4 accent-brand-icon"
                    checked={values[field.name] === true}
                    onChange={(e) => setValues((v) => ({ ...v, [field.name]: e.target.checked }))}
                  />
                ) : (
                  <Input
                    id={id}
                    // `type="number"` would let the browser silently discard a
                    // non-numeric keystroke, so a typo becomes an empty field
                    // and the message says "required" instead of "must be a
                    // number". Text in, our own coercion out.
                    type="text"
                    inputMode={field.type === "string" ? undefined : "decimal"}
                    value={typeof values[field.name] === "string" ? (values[field.name] as string) : ""}
                    onChange={(e) => setValues((v) => ({ ...v, [field.name]: e.target.value }))}
                  />
                )}
              </div>
            );
          })}
        </div>

        {(errors.length > 0 || refusal) && (
          <Notice role="alert" tone="danger" accent>
            {errors.map((e) => <NoticeText key={e}>{e}</NoticeText>)}
            {refusal && <NoticeText>{refusal}</NoticeText>}
          </Notice>
        )}

        <DialogFooter>
          <Button variant="ghost" onClick={onCancel} disabled={busy}>Cancel</Button>
          <Button onClick={submit} disabled={busy}>{busy ? "Starting…" : "Run flow"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

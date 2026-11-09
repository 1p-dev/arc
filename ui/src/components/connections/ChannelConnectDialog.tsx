import { useMemo, useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Notice, NoticeText } from "@/components/ui/notice";
import { useGateway } from "@/gateway/hooks";
import { captureVaultMaterial } from "@/gateway/vaultApi";
import { FieldInput, WhatToSetUp } from "./ConnectDialog";
import { PairingRequests } from "./PairingRequests";
import { firstProblem, initialValues, type ChannelForm, type FieldValues } from "./connection-model";

/**
 * A messaging app that connects with tokens alone. The tokens go to Vault, and config takes their
 * references; the gateway grants the channel its use and starts it from that config change.
 */
export function ChannelConnectDialog({
  form,
  label,
  ownerAgentId,
  enablePatch,
  onClose,
  onConnected,
  onAskAssistant,
}: {
  form: ChannelForm;
  label: string;
  /** The agent the tokens are saved for: this installation's default agent, from the catalogue. */
  ownerAgentId: string;
  /** What the plugin settings need before this app can run, when they keep it off. */
  enablePatch?: Record<string, unknown>;
  onClose: () => void;
  onConnected: () => void;
  onAskAssistant: () => void;
}) {
  const gw = useGateway();
  const steps = useMemo(() => [form.step], [form]);
  const [values, setValues] = useState<FieldValues>(() => initialValues(steps));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [approved, setApproved] = useState<string | null>(null);

  const patch = async (change: Record<string, unknown>) => {
    const current = await gw.request("config.get", {});
    const hash = (current.payload as { hash?: string } | undefined)?.hash;
    const res = await gw.request("config.patch", {
      raw: JSON.stringify(change),
      acknowledged_skills_loaded: true,
      ...(hash ? { baseHash: hash } : {}),
    });
    if (!res.ok) throw new Error(res.error?.message ?? "The setting could not be saved.");
  };

  const submit = async () => {
    const problem = firstProblem(form.step, values);
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const baseUrl = gw.httpBaseUrl;
      const auth = gw.token; // secret-scan-ok
      if (!baseUrl || !auth) throw new Error("Reconnect to the runtime and try again.");
      const refs: Record<string, unknown> = {};
      for (const field of form.step.form.fields) {
        const key = form.secretKeys[field.id];
        const value = values[field.id];
        if (!key || !field.persist || typeof value !== "string") continue;
        const captured = await captureVaultMaterial(baseUrl, auth, value.trim(), {
          operation: "user-prompt",
          agentId: ownerAgentId,
          promptId: `connections-page:${form.channel}`,
          fieldId: field.id,
          fieldLabel: field.label,
          persist: field.persist,
        });
        if (!captured.persisted?.ref) throw new Error(`${field.label} was not saved.`);
        refs[key] = captured.persisted.ref;
      }
      setValues(initialValues(steps));
      if (enablePatch) await patch(enablePatch);
      await patch({ channels: { [form.channel]: { ...form.config, ...refs } } });
      setDone(true);
      onConnected();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "That did not work.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-lg" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{done ? `${label} is set up` : form.step.form.title}</DialogTitle>
          {!done && form.step.form.description && <DialogDescription>{form.step.form.description}</DialogDescription>}
        </DialogHeader>

        {done ? (
          <div className="space-y-3 text-sm">
            {approved ? (
              <p role="status">{approved} can message it now. Send it another message to start.</p>
            ) : (
              <p className="flex items-center gap-2 text-muted-foreground" role="status">
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                It is starting. Send it a message from your own account, and approve yourself here.
              </p>
            )}
            <PairingRequests channel={form.channel} watching={!approved} onApproved={setApproved} />
          </div>
        ) : (
          <div className="space-y-4">
            <WhatToSetUp requirements={{ consoleUrl: form.consoleUrl, notes: form.notes }} />
            {form.step.form.fields.map((field) => (
              <FieldInput
                key={field.id}
                field={field}
                value={values[field.id]}
                onChange={(value) => setValues((current) => ({ ...current, [field.id]: value }))}
              />
            ))}
          </div>
        )}

        {error && (
          <Notice tone="danger" accent compact>
            <NoticeText>{error}</NoticeText>
          </Notice>
        )}

        <DialogFooter className="gap-2">
          {done ? (
            <Button size="sm" onClick={onClose}>Done</Button>
          ) : (
            <>
              <Button size="sm" variant="ghost" onClick={onAskAssistant}>Set up with the assistant</Button>
              <Button size="sm" disabled={busy} onClick={() => void submit()}>
                {busy && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                {form.step.form.submitLabel ?? "Save and connect"}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

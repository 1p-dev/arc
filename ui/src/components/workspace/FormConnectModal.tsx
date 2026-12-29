import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Loader2, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollingWindow } from "@/components/ui/ScrollingWindow";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { FormProvider, ProviderFormField, WorkspaceRemote } from "@/gateway/jobsApi";
import { useJobsApi } from "@/gateway/jobsApi";
import { providerLabel } from "@/components/workspace/cloudMountPaths";

/**
 * Credentials form for the non-OAuth storage providers (webdav/s3/sftp).
 * Renders the server-defined field list from workspace.providers.list and
 * submits via workspace.remote.connectForm. Layers above ServicePickerModal
 * (which stays open behind it and already locks body scroll).
 *
 * Credential values live ONLY in component state here — never persisted,
 * cached, or logged.
 */
export default function FormConnectModal({
  provider,
  fields,
  jobId,
  onClose,
  onConnected,
}: {
  provider: FormProvider;
  fields: ProviderFormField[];
  /** Scope the created remote to this job (matches the OAuth connect flow). */
  jobId?: string;
  /** Close just this modal (the service picker stays open). */
  onClose: () => void;
  /** Fired with the created remote; the host closes both modals and toasts. */
  onConnected: (remote: WorkspaceRemote) => void;
}) {
  const api = useJobsApi();
  const [values, setValues] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const field of fields) {
      if (field.defaultValue !== undefined) initial[field.name] = field.defaultValue;
    }
    return initial;
  });
  const [label, setLabel] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !submitting) onClose();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [onClose, submitting]);

  const setValue = (name: string, value: string) =>
    setValues((prev) => ({ ...prev, [name]: value }));

  const submit = async () => {
    if (submitting) return;
    const trimmed: Record<string, string> = {};
    for (const field of fields) {
      const value = (values[field.name] ?? "").trim();
      if (value) trimmed[field.name] = value;
    }
    const missing = fields.find((field) => field.required && !trimmed[field.name]);
    if (missing) {
      toast.error(`${missing.label} is required.`);
      return;
    }
    setSubmitting(true);
    try {
      const remote = await api.connectFormRemote(provider, trimmed, label.trim() || undefined, jobId);
      onConnected(remote);
    } catch (error) {
      // Keep the form open so the operator can correct and retry.
      toast.error(error instanceof Error ? error.message : "Failed to connect storage.");
    } finally {
      setSubmitting(false);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[210] flex items-center justify-center bg-foreground/40 backdrop-blur-sm animate-in fade-in duration-150"
      onClick={() => !submitting && onClose()}
    >
      <div
        className="bg-card [--window-ground:var(--card)] rounded-lg border border-border shadow-2xl w-[480px] max-w-[92vw] max-h-[90vh] flex flex-col overflow-hidden relative"
        onClick={(e) => e.stopPropagation()}
      >
        <ScrollingWindow
          className="[--window-band:4.25rem]"
          close={
            <button
              type="button"
              onClick={() => !submitting && onClose()}
              className="absolute top-4 right-4 inline-flex items-center justify-center w-9 h-9 rounded-full text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
              aria-label="Close"
            >
              <X className="w-4 h-4" />
            </button>
          }
        >
          <h2 className="text-[15px] font-bold tracking-wider uppercase text-foreground mb-6">
            Connect {providerLabel(provider)}
          </h2>
          <form
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
            className="space-y-4"
          >
            {fields.map((field) => (
              <div key={field.name} className="space-y-1.5">
                <Label htmlFor={`form-connect-${field.name}`} className="text-xs">
                  {field.label}
                  {field.required && <span className="text-destructive"> *</span>}
                </Label>
                {field.type === "select" ? (
                  <Select value={values[field.name] ?? ""} onValueChange={(value) => setValue(field.name, value)}>
                    <SelectTrigger id={`form-connect-${field.name}`} className="text-sm">
                      <SelectValue placeholder={field.placeholder} />
                    </SelectTrigger>
                    {/* Above the z-[210] overlay (Radix portals this to <body>). */}
                    <SelectContent className="z-[220]">
                      {(field.options ?? []).map((option) => (
                        <SelectItem key={option.value} value={option.value} className="text-sm">
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : (
                  <Input
                    id={`form-connect-${field.name}`}
                    type={field.type}
                    // Browsers ignore autoComplete="off" on password inputs and
                    // would offer to save / autofill these storage secrets;
                    // "new-password" actually suppresses that. The data-* flags
                    // opt out of 1Password / LastPass overlays.
                    autoComplete={field.type === "password" ? "new-password" : "off"}
                    data-1p-ignore={field.type === "password" ? "true" : undefined}
                    data-lpignore={field.type === "password" ? "true" : undefined}
                    placeholder={field.placeholder}
                    value={values[field.name] ?? ""}
                    onChange={(e) => setValue(field.name, e.target.value)}
                    className="text-sm"
                  />
                )}
              </div>
            ))}
            <div className="space-y-1.5">
              <Label htmlFor="form-connect-label" className="text-xs">
                Label
              </Label>
              <Input
                id="form-connect-label"
                type="text"
                placeholder="e.g. Team NAS"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                className="text-sm"
              />
            </div>
            <Button type="submit" disabled={submitting} className="w-full">
              {submitting && <Loader2 className="animate-spin" />}
              Connect
            </Button>
          </form>
        </ScrollingWindow>
      </div>
    </div>,
    document.body,
  );
}

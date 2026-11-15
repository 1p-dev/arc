import { useCallback, useState } from "react";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { useDevMode } from "@/contexts/DevModeContext";
import { useGateway } from "@/gateway/hooks";
import {
  publishPromptCaptureEnabled,
  usePromptCaptureEnabled,
} from "@/hooks/usePromptCaptureEnabled";
import { Switch } from "@/components/ui/switch";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { AdminSettingRow, SWITCH_REACH_CLASS } from "./AdminSettingRow";

/**
 * The prompt-capture debug switch, a row of the Advanced group on Admin >
 * Installation > Runtime.
 *
 * `diagnostics.promptCapture` (#730) makes the runtime keep the exact input it
 * sent to the model. It is off by default and it is expensive to leave on --
 * the reason it was switched off in the first place was 16,141 capture files,
 * about 1.9 GB, sitting in customers' workspaces -- so it is a debug control
 * and not a setting: shown only while Advanced is on, worded so an operator
 * knows what switching it on costs, and read and written through the ordinary
 * owner-only config path (`config.get` for the value and the hash a patch
 * pins itself to, `config.patch` for the write). No new persistence.
 *
 * The change is LIVE. Nothing caches the switch: the gateway graph reads it
 * off the runtime config snapshot, which the write has already replaced in
 * process, and the plugin loader's graph -- where the `llm_input` hook that
 * captures actually runs -- takes the shared cell or re-reads the config file
 * within fifteen seconds (`runtime/src/agents/prompt-config/capture.ts`). The
 * patch is classified as a no-op change in the gateway's reload plan
 * (`config-reload-plan.ts`), so it neither restarts the runtime nor drops the
 * socket, and the Observe page and the Prompt tab's capture panels come and go
 * with it: `usePromptCaptureEnabled` is pushed the new value here and re-reads
 * on the runtime's `config.changed` broadcast.
 */
export function PromptCaptureToggle() {
  const { devMode } = useDevMode();
  const gw = useGateway();
  const { enabled, loading } = usePromptCaptureEnabled();
  const [saving, setSaving] = useState(false);
  // The spinner beside the switch waits 300 ms, so a quick read or write shows none (ui-design).
  const busy = useDelayedTrue(loading || saving, LOADER_DELAY_MS);

  const apply = useCallback(
    async (next: boolean) => {
      setSaving(true);
      try {
        // The hash is read immediately before the patch, so the write refuses
        // rather than clobbers if the config moved under this page.
        const getRes = await gw.request("config.get", {});
        if (!getRes.ok) throw new Error("Couldn't read the config");
        const freshHash = (getRes.payload as { hash?: string } | undefined)?.hash;
        // [g1-patch] config.patch requires acknowledged_skills_loaded:true; the
        // UI acknowledges on the operator's behalf (human-supervised).
        const params: Record<string, unknown> = {
          raw: JSON.stringify({ diagnostics: { promptCapture: next } }),
          acknowledged_skills_loaded: true,
        };
        if (freshHash) params.baseHash = freshHash;
        const patchRes = await gw.request("config.patch", params);
        if (!patchRes.ok) {
          throw new Error((patchRes.error as { message?: string })?.message ?? "Patch failed");
        }
        publishPromptCaptureEnabled(next);
        toast.success(
          next
            ? "Prompt capture is on. It applies to the next model call."
            : "Prompt capture is off. Nothing more will be written.",
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(`Couldn't change prompt capture: ${msg}`);
      } finally {
        setSaving(false);
      }
    },
    [gw],
  );

  if (!devMode) return null;

  return (
    <AdminSettingRow
      title="Prompt capture"
      data-prompt-capture
      help={
        <>
          Writes every model call's full input (the whole system prompt, every tool schema and the message that
          triggered it, around 150 to 200 KB a turn) into Player One's state directory for debugging, keeping the
          newest 20 captures per agent. Off by default: leave it off unless you are looking at something, since it
          costs disk on every turn. It takes effect at once, with no restart, and while it is on the Observe page and
          the capture panels on an agent's Prompt tab come back.
        </>
      }
      control={() => (
        <>
          {busy ? <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-hidden="true" /> : null}
          <Switch
            aria-label="Prompt capture"
            className={SWITCH_REACH_CLASS}
            checked={enabled}
            disabled={loading || saving}
            onCheckedChange={(checked) => void apply(checked)}
          />
        </>
      )}
    />
  );
}

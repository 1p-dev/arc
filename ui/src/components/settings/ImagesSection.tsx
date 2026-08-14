import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { Check, Loader2 } from "lucide-react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useConnectedModels, type ModelChoice } from "@/monitors/hooks";
import { groupModelsByFamily } from "@/components/modelProviders";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

// The image-generation default lives in gateway config at
// `agents.defaults.imageGenerationModel` (a `provider/model` ref, accepted as a
// bare string or `{ primary }`). It is the field the image_generate tool and
// runtime already read, so a selection here flows straight through to
// generation. We read/write it via the same config.get / config.patch RPCs the
// other settings sections use.
interface ConfigPayload {
  hash?: string;
  config?: {
    agents?: {
      defaults?: {
        imageGenerationModel?: string | { primary?: string };
      };
    };
  };
}

function resolveCurrentRef(value: string | { primary?: string } | undefined): string | null {
  if (!value) return null;
  if (typeof value === "string") return value.trim() || null;
  return value.primary?.trim() || null;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-02-19" -> "Feb 2026", for the picker card. */
function formatReleased(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const [y, m] = iso.split("-");
  const mi = Number(m) - 1;
  return y && mi >= 0 && mi < 12 ? `${MONTHS[mi]} ${y}` : iso;
}

type ImageOption = ModelChoice & { imported: boolean };

const IMAGES_ASSIST_DEF = defineAssist({
  id: "settings-images",
  title: "Image Models",
  coverage: {
    level: "partial",
    notes:
      "The assistant generates images and can list and recommend image models; choosing the default " +
      "on this tab is the operator's pick (a single config setting). Generating is a tool, not this page.",
  },
  summary:
    "Settings → Images (the Image Models tab): pick the default model the image-generation tool uses, " +
    "from the image-capable models of connected providers (plus an Automatic option). Image generation " +
    "is billed per image. The assistant generates images and recommends models with its tools; setting " +
    "the default here is the operator's pick.",
  skills: ["ui-images"],
  panel: {
    autoOpen: true,
    title: "Image Models",
    placeholder: "Ask about image models…",
    greeting: "I can generate an image, or help you pick which model draws them by default.",
  },
  prompts: [
    {
      id: "pick-image-model",
      label: "Which image model should I use?",
      prompt:
        "Help me choose a default image-generation model from the ones I have connected -- what each is " +
        "good at, and the cost trade-off.",
    },
    {
      id: "generate-image",
      label: "Generate an image",
      mode: "draft",
      prompt: "Generate an image for me: ",
    },
  ],
});

export function ImagesSection() {
  useAssistDefinition(IMAGES_ASSIST_DEF, "tab");
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const { models, loading: modelsLoading } = useConnectedModels();

  const [currentRef, setCurrentRef] = useState<string | null>(null);
  const [loadingConfig, setLoadingConfig] = useState(true);
  // The ref currently being saved (or "__clear__" for the Automatic option), so
  // the row can show a spinner and every row can disable while a write is live.
  const [saving, setSaving] = useState<string | null>(null);

  const loadConfig = useCallback(async () => {
    if (status !== "connected") return;
    setLoadingConfig(true);
    try {
      const res = await gw.request("config.get", {});
      if (res.ok) {
        const payload = res.payload as ConfigPayload;
        setCurrentRef(resolveCurrentRef(payload.config?.agents?.defaults?.imageGenerationModel));
      }
    } finally {
      setLoadingConfig(false);
    }
  }, [gw, status]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  // Providers whose models carry curated capability metadata. For these we trust
  // the catalogue's `image` capability tag. For everything else (a raw custom /
  // discovered endpoint, whose models arrive with no capabilities) we cannot
  // tell which models generate images, so we show them ALL marked "imported" and
  // let the operator choose -- the agreed rule for non-curated providers.
  const curatedProviders = useMemo(() => {
    const set = new Set<string>();
    for (const m of models) {
      if (m.capabilities && Object.keys(m.capabilities).length > 0) set.add(m.provider);
    }
    return set;
  }, [models]);

  const options = useMemo<ImageOption[]>(() => {
    const out: ImageOption[] = [];
    for (const m of models) {
      const isCuratedImage = m.capabilities?.image === "native";
      if (isCuratedImage) {
        out.push({ ...m, imported: false });
      } else if (!curatedProviders.has(m.provider)) {
        out.push({ ...m, imported: true });
      }
    }
    return out;
  }, [models, curatedProviders]);

  const groups = useMemo(() => groupModelsByFamily(options), [options]);

  const apply = useCallback(
    async (ref: string | null) => {
      setSaving(ref ?? "__clear__");
      try {
        const getRes = await gw.request("config.get", {});
        if (!getRes.ok) throw new Error("Failed to read config");
        const freshHash = (getRes.payload as ConfigPayload).hash;

        const patch = { agents: { defaults: { imageGenerationModel: ref ?? null } } };
        // [g1-patch] config.patch requires acknowledged_skills_loaded:true; the
        // UI acknowledges on the operator's behalf (human-supervised).
        const params: Record<string, unknown> = {
          raw: JSON.stringify(patch),
          acknowledged_skills_loaded: true,
        };
        if (freshHash) params.baseHash = freshHash;

        const patchRes = await gw.request("config.patch", params);
        if (!patchRes.ok) {
          throw new Error((patchRes.error as { message?: string })?.message ?? "Patch failed");
        }
        setCurrentRef(ref);
        toast.success(ref ? `Image model set to ${ref}` : "Image model set to automatic");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(
          /rate limit/i.test(msg)
            ? `Too many changes too quickly. ${msg.replace(/^.*?rate limit/i, "Rate limit")}`
            : `Couldn't save image model: ${msg}`,
        );
      } finally {
        setSaving(null);
      }
    },
    [gw],
  );

  const busy = modelsLoading || loadingConfig;

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold">Images</h2>
        <p className="text-sm text-muted-foreground mt-1">
          Choose the default model the image generation tool uses. Only providers you have connected
          appear here, so connecting Gemini or OpenAI lights up their image models automatically.
          Image generation is billed per image and always uses a connected provider's credentials.
        </p>
      </div>

      {busy ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading models…
        </div>
      ) : groups.length === 0 ? (
        <div className="rounded-md border border-border p-4 text-sm text-muted-foreground">
          No image-capable models are available yet. Connect an image-capable provider (such as
          OpenAI or Google) on the Providers tab, then return here.
        </div>
      ) : (
        <div className="space-y-5">
          <button
            type="button"
            disabled={saving !== null}
            onClick={() => apply(null)}
            className={`w-full text-left rounded-md border p-3 text-sm ${
              currentRef === null ? "border-primary bg-primary/5" : "border-border hover:bg-muted/40"
            }`}
          >
            <span className="font-medium">Automatic</span>
            <span className="block text-xs text-muted-foreground">
              Let the tool pick a connected image provider for you.
            </span>
          </button>

          {groups.map(({ family, models: famModels }) => (
            <div key={family.id} className="space-y-2">
              <div className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
                {family.logo ? (
                  <img src={family.logo} alt="" className="h-4 w-4 rounded-sm" />
                ) : null}
                {family.label}
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {famModels.map((m) => {
                  const ref = `${m.provider}/${m.id}`;
                  const selected = currentRef === ref;
                  const released = formatReleased(m.releasedAt);
                  const description = m.description ?? m.tagline;
                  return (
                    <button
                      key={ref}
                      type="button"
                      disabled={saving !== null}
                      onClick={() => apply(ref)}
                      className={`flex flex-col gap-1 rounded-md border p-3 text-left text-sm ${
                        selected ? "border-primary bg-primary/5" : "border-border hover:bg-muted/40"
                      }`}
                    >
                      <span className="flex items-center gap-1.5">
                        {selected ? <Check className="h-4 w-4 shrink-0 text-primary" /> : null}
                        <span className="font-medium">{m.name}</span>
                        {m.recommended ? (
                          <span className="rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                            Recommended
                          </span>
                        ) : null}
                        {saving === ref ? <Loader2 className="ml-auto h-4 w-4 animate-spin" /> : null}
                      </span>
                      {released ? (
                        <span className="text-[11px] text-muted-foreground/70">
                          Released {released}
                        </span>
                      ) : null}
                      {description ? (
                        <span className="text-xs text-muted-foreground">{description}</span>
                      ) : null}
                      {m.imported ? (
                        <span className="text-xs text-[hsl(var(--status-warn))]">
                          Imported / uncurated — pick this only if it generates images.
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

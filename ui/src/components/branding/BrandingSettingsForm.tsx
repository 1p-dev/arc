import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, Check, Upload, X } from "lucide-react";
import { AvatarCropDialog } from "@/components/AvatarCropDialog";
import { BrandMark } from "@/components/BrandMark";
import { Button } from "@/components/ui/button";
import { useSiteSettings } from "@/contexts/SiteSettingsContext";
import { cn } from "@/lib/utils";

/**
 * The site's own look. The operator's profile half ("user") left this form on
 * 2026-09-23: their name, line and picture are on their contact card now
 * (Contacts, the operator's card), so both scopes show the same site fields.
 */
export type BrandingFormScope = "all" | "site";

interface BrandingSettingsFormProps {
  scope?: BrandingFormScope;
  className?: string;
  onComplete?: () => void;
  saveLabel?: string;
  showDescriptionField?: boolean;
}

function ImageUploadSlot({
  value,
  onFileChosen,
  onRemove,
  label,
  sizeClassName = "h-40 w-40 sm:h-44 sm:w-44",
  background,
  hint,
}: {
  value?: string;
  onFileChosen: (file: File) => void;
  onRemove: () => void;
  label: string;
  sizeClassName?: string;
  /** Inline style for the slot when EMPTY (no image) — useful to preview
   *  how the asset will look on its target surface (dark navy topbar). */
  background?: React.CSSProperties;
  hint?: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const [isDragActive, setIsDragActive] = useState(false);

  const handleChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) onFileChosen(file);
    e.target.value = "";
  }, [onFileChosen]);

  const enter = useCallback((e: React.DragEvent<HTMLButtonElement>) => {
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDragActive(true);
  }, []);
  const leave = useCallback((e: React.DragEvent<HTMLButtonElement>) => {
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setIsDragActive(false);
  }, []);
  const over = useCallback((e: React.DragEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  }, []);
  const drop = useCallback((e: React.DragEvent<HTMLButtonElement>) => {
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDragActive(false);
    const file = e.dataTransfer.files[0];
    if (file) onFileChosen(file);
  }, [onFileChosen]);

  return (
    <div className="space-y-1.5">
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        aria-label={`${label} image file`}
        className="hidden"
        onChange={handleChange}
      />
      <div className={cn("relative shrink-0", sizeClassName)}>
        <button
          type="button"
          aria-label={value ? `Change ${label.toLowerCase()}` : label}
          onClick={() => inputRef.current?.click()}
          onDrop={drop}
          onDragEnter={enter}
          onDragLeave={leave}
          onDragOver={over}
          className={cn(
            "group relative flex h-full w-full items-center justify-center overflow-hidden rounded-lg border-2 border-dashed transition-[border-color,box-shadow,background-color] hover:border-primary focus:outline-none focus:ring-1 focus:ring-ring",
            value ? "" : "bg-background",
            isDragActive
              ? "border-primary bg-primary/10 ring-4 ring-primary/20 shadow-[0_0_0_1px_hsl(var(--primary)/0.45),0_0_32px_hsl(var(--primary)/0.35)]"
              : "border-border shadow-none",
          )}
          style={value ? undefined : background}
        >
          {value ? (
            <>
              <img src={value} alt="" className="h-full w-full object-contain" draggable={false} />
              <span
                className={cn(
                  "absolute inset-0 flex items-center justify-center bg-black/40 transition-opacity group-hover:opacity-100",
                  isDragActive ? "opacity-100" : "opacity-0",
                )}
              >
                <Camera className="h-6 w-6 text-white" />
              </span>
            </>
          ) : (
            <span className={cn(
              "flex flex-col items-center gap-1",
              background ? "text-white/80" : "text-muted-foreground",
            )}>
              <Upload className="h-6 w-6" />
              <span className="text-xs font-medium">{label}</span>
            </span>
          )}
        </button>
        {value ? (
          <button
            type="button"
            onClick={onRemove}
            className="absolute -right-2 -top-2 flex h-7 w-7 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-sm transition-colors hover:bg-destructive hover:text-destructive-foreground"
            title={`Remove ${label.toLowerCase()}`}
          >
            <X className="h-4 w-4" />
          </button>
        ) : null}
      </div>
      {hint ? <p className="text-[11px] text-muted-foreground max-w-[200px]">{hint}</p> : null}
    </div>
  );
}

export function BrandingSettingsForm({
  className,
  onComplete,
  saveLabel = "Save branding",
  showDescriptionField = true,
  scope = "all",
}: BrandingSettingsFormProps) {
  const { settings, update, siteLogoUrl, siteIconUrl } = useSiteSettings();
  const [companyName, setCompanyName] = useState(settings.siteName || "Easy");
  const [description, setDescription] = useState(settings.siteDescription || "AI agent orchestration platform");
  // The server no longer sends the existing logo dataURL (it's served as a
  // hosted asset). `logoDataUrl` holds a freshly-adjusted proportional logo;
  // the current logo
  // is shown from `siteLogoUrl`. `logoTouched` marks that the operator changed
  // the logo this session, so save only writes it then (avoids re-sending — or
  // worse, clobbering — the existing logo when it wasn't edited).
  const [logoDataUrl, setLogoDataUrl] = useState<string | undefined>(undefined);
  const [logoTouched, setLogoTouched] = useState(false);
  const [siteIconDataUrl, setSiteIconDataUrl] = useState<string | undefined>(undefined);
  const [siteIconTouched, setSiteIconTouched] = useState(false);
  // App icon and topbar wordmark are hosted assets (their dataURLs are stripped
  // from the wire), so local state starts empty and the CURRENT asset is shown
  // from the hosted `topbarLogoUrl` (via context). Like the
  // logo, only write them on save when the operator actually changed them this
  // session (the `*Touched` flag): omitting the key preserves the existing hosted
  // asset; sending `null` for an untouched field would clear it.
  const [topbarLogoDataUrl, setTopbarLogoDataUrl] = useState<string | undefined>(undefined);
  const [topbarLogoTouched, setTopbarLogoTouched] = useState(false);
  const [cropFile, setCropFile] = useState<{
    file: File;
    target: "site" | "icon" | "topbar";
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setCompanyName(settings.siteName || "Easy");
    setDescription(settings.siteDescription || "AI agent orchestration platform");
    setLogoDataUrl(undefined);
    setLogoTouched(false);
    setSiteIconDataUrl(undefined);
    setSiteIconTouched(false);
    setTopbarLogoDataUrl(undefined);
    setTopbarLogoTouched(false);
    // Depend on the hosted-asset flags (hasSiteLogo/hasSiteIcon/hasTopbarLogo),
    // NOT the dataURL fields — those are stripped from the wire and always
    // undefined, so they'd never fire this effect to clear the *Touched flags
    // after a save (which would re-upload the full base64 on the next save).
  }, [
    settings.siteName, settings.siteDescription, settings.hasSiteLogo, settings.hasSiteIcon,
    settings.hasTopbarLogo,
  ]);

  const validateAndStart = useCallback((
    file: File,
    target: "site" | "icon" | "topbar",
  ) => {
    if (!file.type.startsWith("image/")) {
      setError("Choose an image file.");
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      setError("Use an image under 10 MB.");
      return;
    }
    setError(null);
    if (target === "topbar") {
      const reader = new FileReader();
      reader.onload = () => {
        const result = reader.result;
        if (typeof result === "string") { setTopbarLogoDataUrl(result); setTopbarLogoTouched(true); }
      };
      reader.readAsDataURL(file);
      return;
    }
    setCropFile({ file, target });
  }, []);

  // Both scopes are the site's now (see `BrandingFormScope`).
  const showSite = scope === "all" || scope === "site";

  const handleSave = useCallback(async () => {
    const nextName = companyName.trim() || "Easy";
    const nextDescription = description.trim() || "AI agent orchestration platform";
    setSaving(true);
    setError(null);
    try {
      const patch: Parameters<typeof update>[0] = {
        brandingCompletedAt: settings.brandingCompletedAt || new Date().toISOString(),
      };
      if (showSite) {
        patch.siteName = nextName;
        patch.siteDescription = nextDescription;
      }
      // Only write image assets (display logo, app icon, topbar wordmark) when the
      // operator actually changed them this session. Their dataURLs are stripped
      // from the wire and served as hosted assets, so omitting the key preserves
      // the existing hosted asset; sending `null` for an untouched field would
      // clear it, and re-sending the unchanged dataURL would waste the upload.
      if (logoTouched) patch.siteLogoDataUrl = logoDataUrl ?? null;
      if (siteIconTouched) patch.siteIconDataUrl = siteIconDataUrl ?? null;
      if (topbarLogoTouched) patch.topbarLogoDataUrl = topbarLogoDataUrl ?? null;
      await update(patch);
      onComplete?.();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "Could not save branding.");
    } finally {
      setSaving(false);
    }
  }, [
    companyName, description, logoDataUrl, logoTouched, siteIconDataUrl, siteIconTouched,
    topbarLogoDataUrl, topbarLogoTouched,
    onComplete, settings.brandingCompletedAt, showSite, update,
  ]);

  const askRemoveLogo = useCallback(() => {
    if (!window.confirm("Remove the current logo?")) return;
    setLogoDataUrl(undefined);
    setLogoTouched(true);
  }, []);
  const askRemoveSiteIcon = useCallback(() => {
    if (!window.confirm("Remove the current app icon?")) return;
    setSiteIconDataUrl(undefined);
    setSiteIconTouched(true);
  }, []);
  const askRemoveTopbarLogo = useCallback(() => {
    if (!window.confirm("Remove the topbar logo?")) return;
    setTopbarLogoDataUrl(undefined);
    setTopbarLogoTouched(true);
  }, []);

  const canSave = companyName.trim().length > 0;
  const displayLogoPreview = logoDataUrl ?? (logoTouched ? undefined : siteLogoUrl);
  const appIconPreview = siteIconDataUrl ?? (siteIconTouched ? undefined : siteIconUrl);

  return (
    <div className={cn("space-y-6", className)}>
      {/* Identity: what the instance is called and what it looks like. The
          preview sits inside this section rather than floating above the page,
          because these are the fields that drive it. */}
      <div className="space-y-5">
        {showSite && (
          <div>
            <h2 className="text-base font-semibold text-foreground mb-0.5">Identity</h2>
            <p className="text-xs text-muted-foreground">
              What this installation is called and the artwork it presents. The wide logo and the
              square icon are used in different places, so they are set separately.
            </p>
          </div>
        )}
      <div className="max-w-[500px] space-y-2">
        <div className="text-xs font-medium text-muted-foreground">App preview</div>
        <div className="rounded-lg border border-border bg-background p-4">
          <div className="flex items-start gap-3">
            <BrandMark
              name={companyName}
              logoDataUrl={appIconPreview}
              className="h-12 w-12 shrink-0"
            />
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold text-foreground">
                {companyName || "Company name"}
              </div>
              <div className="mt-1 overflow-hidden text-xs leading-relaxed text-muted-foreground [display:-webkit-box] [-webkit-box-orient:vertical] [-webkit-line-clamp:2]">
                {description || "AI agent orchestration platform"}
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-6 lg:flex-row lg:items-start">
        {/* Left: brand assets + company info */}
        {showSite && <div className="min-w-0 flex-1">
          {/* Sized to the artwork, not to the column. The logo slot used to be
              w-full inside a greedy 1fr track, so it stretched the width of the
              page for an image that is only ever a few hundred pixels wide. */}
          <div className="flex flex-wrap items-start gap-5">
            <div className="min-w-0 space-y-1.5">
              <div className="text-xs font-medium text-muted-foreground">Display logo</div>
              <ImageUploadSlot
                value={displayLogoPreview}
                onFileChosen={(f) => validateAndStart(f, "site")}
                onRemove={askRemoveLogo}
                label="Display logo"
                sizeClassName="h-28 w-56 sm:w-64"
                hint="The sign-in screen, the dashboard's branding card and the link-preview image shared to chat and social. The sign-in screen shows it on a dark background, so a logo with light lettering reads best there. Proportions are preserved, so a wide wordmark stays wide."
              />
            </div>
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-muted-foreground">App icon</div>
              <ImageUploadSlot
                value={appIconPreview}
                onFileChosen={(f) => validateAndStart(f, "icon")}
                onRemove={askRemoveSiteIcon}
                label="App icon"
                sizeClassName="h-28 w-28"
                hint="Becomes the browser tab favicon, the apple-touch icon and the installed-app icon. Falls back to a generated icon from the name."
              />
            </div>
          </div>

          <div className="mt-5 min-w-0 space-y-4">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-muted-foreground">Company or Brand Name</label>
              <input
                className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:ring-1 focus:ring-ring"
                value={companyName}
                onChange={(event) => setCompanyName(event.target.value)}
                placeholder="Easy"
              />
              <p className="text-[11px] text-muted-foreground">
                The browser tab title, the dashboard card, and the fallback the app icon is generated from.
              </p>
            </div>

            {showDescriptionField ? (
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-muted-foreground">Description</label>
                <textarea
                  rows={3}
                  className="w-full resize-none rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:ring-1 focus:ring-ring"
                  value={description}
                  onChange={(event) => setDescription(event.target.value)}
                  placeholder="AI agent orchestration platform"
                />
                <p className="text-[11px] text-muted-foreground">
                  The tagline under the dashboard card, and the page meta description used for search and link previews.
                </p>
              </div>
            ) : null}
          </div>

        </div>}

      </div>
      </div>

      {/* The Colours section (Topbar, Topbar icons, Accent) went on 2026-10-13
          (planning/ui-shell B66): nothing in the shell is tenant-coloured, so
          the page is identity only, and Save sends no colour keys. */}
      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-6">
        <Button type="button" onClick={handleSave} disabled={!canSave || saving}>
          <Check className="mr-2 h-4 w-4" />
          {saveLabel}
        </Button>
      </div>

      {error ? (
        <p className="text-xs text-destructive">{error}</p>
      ) : null}

      <AvatarCropDialog
        file={cropFile?.file ?? null}
        title={
          cropFile?.target === "topbar" ? "Adjust topbar logo"
          : cropFile?.target === "icon" ? "Adjust app icon"
          : "Adjust display logo"
        }
        description={cropFile?.target === "site"
          ? "The complete logo is resized without changing its proportions."
          : "Drag the image to position it inside the crop."}
        outputType="image/png"
        outputQuality={0.92}
        viewportSize={360}
        mode={cropFile?.target === "site" || cropFile?.target === "topbar" ? "raw" : "square"}
        allowModeChange={false}
        onConfirm={(dataUrl) => {
          if (cropFile?.target === "topbar") { setTopbarLogoDataUrl(dataUrl); setTopbarLogoTouched(true); }
          else if (cropFile?.target === "icon") { setSiteIconDataUrl(dataUrl); setSiteIconTouched(true); }
          else { setLogoDataUrl(dataUrl); setLogoTouched(true); }
          setCropFile(null);
        }}
        onCancel={() => setCropFile(null)}
      />
    </div>
  );
}

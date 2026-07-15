import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, Check, Upload, X } from "lucide-react";
import { AvatarCropDialog } from "@/components/AvatarCropDialog";
import { BrandMark } from "@/components/BrandMark";
import { Button } from "@/components/ui/button";
import { useSiteSettings } from "@/contexts/SiteSettingsContext";
import { cn } from "@/lib/utils";

interface BrandingSettingsFormProps {
  className?: string;
  onComplete?: () => void;
  saveLabel?: string;
  showDescriptionField?: boolean;
}

function getPreviewTextColor(hex: string | undefined): string {
  if (!hex) return "#ffffff";
  const raw = hex.startsWith("#") ? hex.slice(1) : hex;
  if (raw.length !== 3 && raw.length !== 6) return "#ffffff";
  const norm = raw.length === 3 ? raw.split("").map((c) => c + c).join("") : raw;
  const r = parseInt(norm.slice(0, 2), 16) / 255;
  const g = parseInt(norm.slice(2, 4), 16) / 255;
  const b = parseInt(norm.slice(4, 6), 16) / 255;
  if ([r, g, b].some((v) => Number.isNaN(v))) return "#ffffff";
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance < 0.55 ? "#ffffff" : "#232351";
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
}: BrandingSettingsFormProps) {
  const { settings, update, siteLogoUrl, siteIconUrl, userAvatarUrl } = useSiteSettings();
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
  const [logoScale, setLogoScale] = useState<number>(settings.logoScale ?? 1);
  // App icon, topbar wordmark, and avatar are hosted assets (their dataURLs are stripped
  // from the wire), so local state starts empty and the CURRENT asset is shown
  // from the hosted `topbarLogoUrl` / `userAvatarUrl` (via context). Like the
  // logo, only write them on save when the operator actually changed them this
  // session (the `*Touched` flag): omitting the key preserves the existing hosted
  // asset; sending `null` for an untouched field would clear it.
  const [topbarLogoDataUrl, setTopbarLogoDataUrl] = useState<string | undefined>(undefined);
  const [topbarLogoTouched, setTopbarLogoTouched] = useState(false);
  const [topbarColor, setTopbarColor] = useState<string | undefined>(settings.topbarColor);
  const [accentColor, setAccentColor] = useState<string | undefined>(settings.accentColor);
  const [topbarIconColor, setTopbarIconColor] = useState<string | undefined>(settings.topbarIconColor);
  const [userName, setUserName] = useState(settings.userName || "");
  const [userRole, setUserRole] = useState(settings.userRole || "Head of AI");
  const [userAvatarDataUrl, setUserAvatarDataUrl] = useState<string | undefined>(undefined);
  const [userAvatarTouched, setUserAvatarTouched] = useState(false);
  const [cropFile, setCropFile] = useState<{
    file: File;
    target: "site" | "icon" | "topbar" | "user";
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
    setLogoScale(settings.logoScale ?? 1);
    setTopbarLogoDataUrl(undefined);
    setTopbarLogoTouched(false);
    setTopbarColor(settings.topbarColor);
    setAccentColor(settings.accentColor);
    setTopbarIconColor(settings.topbarIconColor);
    setUserName(settings.userName || "");
    setUserRole(settings.userRole || "Head of AI");
    setUserAvatarDataUrl(undefined);
    setUserAvatarTouched(false);
    // Depend on the hosted-asset flags (hasSiteLogo/hasSiteIcon/hasTopbarLogo/hasUserAvatar),
    // NOT the dataURL fields — those are stripped from the wire and always
    // undefined, so they'd never fire this effect to clear the *Touched flags
    // after a save (which would re-upload the full base64 on the next save).
  }, [
    settings.siteName, settings.siteDescription, settings.hasSiteLogo, settings.hasSiteIcon,
    settings.hasTopbarLogo, settings.hasUserAvatar,
    settings.topbarColor, settings.accentColor, settings.topbarIconColor,
    settings.userName, settings.userRole, settings.logoScale,
  ]);

  const validateAndStart = useCallback((
    file: File,
    target: "site" | "icon" | "topbar" | "user",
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

  const handleSave = useCallback(async () => {
    const nextName = companyName.trim() || "Easy";
    const nextDescription = description.trim() || "AI agent orchestration platform";
    const nextUserName = userName.trim() || "User";
    const nextUserRole = userRole.trim() || "Head of AI";
    setSaving(true);
    setError(null);
    try {
      const patch: Parameters<typeof update>[0] = {
        siteName: nextName,
        siteDescription: nextDescription,
        topbarColor: topbarColor ?? null,
        accentColor: accentColor ?? null,
        topbarIconColor: topbarIconColor ?? null,
        userName: nextUserName,
        userRole: nextUserRole,
        logoScale,
        brandingCompletedAt: settings.brandingCompletedAt || new Date().toISOString(),
      };
      // Only write image assets (display logo, app icon, topbar wordmark, avatar) when the
      // operator actually changed them this session. Their dataURLs are stripped
      // from the wire and served as hosted assets, so omitting the key preserves
      // the existing hosted asset; sending `null` for an untouched field would
      // clear it, and re-sending the unchanged dataURL would waste the upload.
      if (logoTouched) patch.siteLogoDataUrl = logoDataUrl ?? null;
      if (siteIconTouched) patch.siteIconDataUrl = siteIconDataUrl ?? null;
      if (topbarLogoTouched) patch.topbarLogoDataUrl = topbarLogoDataUrl ?? null;
      if (userAvatarTouched) patch.userAvatarDataUrl = userAvatarDataUrl ?? null;
      await update(patch);
      onComplete?.();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "Could not save branding.");
    } finally {
      setSaving(false);
    }
  }, [
    companyName, description, logoDataUrl, logoTouched, siteIconDataUrl, siteIconTouched,
    logoScale, topbarLogoDataUrl, topbarLogoTouched, topbarColor, accentColor, topbarIconColor,
    userName, userRole, userAvatarDataUrl, userAvatarTouched,
    onComplete, settings.brandingCompletedAt, update,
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
  const askRemoveUserAvatar = useCallback(() => {
    if (!window.confirm("Remove your avatar?")) return;
    setUserAvatarDataUrl(undefined);
    setUserAvatarTouched(true);
  }, []);

  const canSave = companyName.trim().length > 0;
  const displayLogoPreview = logoDataUrl ?? (logoTouched ? undefined : siteLogoUrl);
  const appIconPreview = siteIconDataUrl ?? (siteIconTouched ? undefined : siteIconUrl);

  return (
    <div className={cn("space-y-6", className)}>
      {/* ----- Brand: company info + independent display logo and app icon ----- */}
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
        <div className="min-w-0 flex-1">
          <div className="mb-3">
            <h3 className="text-sm font-semibold text-foreground">Brand assets</h3>
            <p className="text-xs text-muted-foreground">
              Use a proportional logo for display surfaces and a separate square icon for the app.
            </p>
          </div>
          <div className="grid gap-5 sm:grid-cols-[minmax(0,1fr)_9rem] sm:items-start">
            <div className="min-w-0 space-y-1.5">
              <div className="text-xs font-medium text-muted-foreground">Display logo</div>
              <ImageUploadSlot
                value={displayLogoPreview}
                onFileChosen={(f) => validateAndStart(f, "site")}
                onRemove={askRemoveLogo}
                label="Display logo"
                sizeClassName="h-32 w-full sm:h-36"
                hint="Shown on the dashboard and login screen. Its original proportions are preserved."
              />
            </div>
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-muted-foreground">App icon</div>
              <ImageUploadSlot
                value={appIconPreview}
                onFileChosen={(f) => validateAndStart(f, "icon")}
                onRemove={askRemoveSiteIcon}
                label="App icon"
                sizeClassName="h-32 w-32 sm:h-36 sm:w-36"
                hint="Square icon for browser tabs, installed apps, and shortcuts."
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
                  Used for the page meta description, social sharing description, PWA manifest, and generated sharing image.
                </p>
              </div>
            ) : null}
          </div>

          {displayLogoPreview ? (
            <div className="mt-4 max-w-[360px] space-y-2">
              <div className="flex items-center justify-between">
                <label className="text-xs font-medium text-muted-foreground">Logo size</label>
                <span className="text-[11px] tabular-nums text-muted-foreground">{Math.round(logoScale * 100)}%</span>
              </div>
              {/* Live topbar preview — mirrors the real topbar sizing so the
                  operator can dial in a comfortable scale before saving. */}
              <div
                className="flex h-[56px] items-center overflow-hidden rounded-lg border border-border px-4"
                style={{ background: topbarColor || "hsl(var(--brand-950))" }}
              >
                <img
                  src={displayLogoPreview}
                  alt=""
                  style={{ "--logo-scale": String(logoScale) } as React.CSSProperties}
                  className="max-h-[calc(40px*var(--logo-scale))] max-w-[280px] w-auto h-auto object-contain"
                  draggable={false}
                />
              </div>
              <input
                type="range"
                min={0.5}
                max={2}
                step={0.1}
                value={logoScale}
                onChange={(event) => setLogoScale(Number(event.target.value))}
                className="w-full accent-[hsl(var(--brand-icon))]"
              />
              <p className="text-[11px] text-muted-foreground">Drag to resize your logo in the topbar — the preview updates live.</p>
            </div>
          ) : null}
        </div>

        {/* Right: your profile (sidebar user card) */}
        <div className="min-w-0 flex-1 lg:border-l lg:border-border lg:pl-6">
          <div className="mb-3">
            <h3 className="text-sm font-semibold text-foreground">Your profile</h3>
            <p className="text-xs text-muted-foreground">
              Shown in the sidebar user card. Distinct from the brand assets on the left.
            </p>
          </div>
          <div className="flex flex-col gap-5 sm:flex-row sm:items-start">
            <ImageUploadSlot
              value={userAvatarDataUrl ?? (userAvatarTouched ? undefined : userAvatarUrl)}
              onFileChosen={(f) => validateAndStart(f, "user")}
              onRemove={askRemoveUserAvatar}
              label="Avatar"
              sizeClassName="h-32 w-32"
              hint="Square image (e.g. headshot). Falls back to your initials if empty."
            />
            <div className="min-w-0 flex-1 space-y-4">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-muted-foreground">Name</label>
                <input
                  className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:ring-1 focus:ring-ring"
                  value={userName}
                  onChange={(event) => setUserName(event.target.value)}
                  placeholder="contributor"
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-muted-foreground">Role / Title</label>
                <input
                  className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:ring-1 focus:ring-ring"
                  value={userRole}
                  onChange={(event) => setUserRole(event.target.value)}
                  placeholder="Head of AI"
                />
                <p className="text-[11px] text-muted-foreground">
                  Shown as a small navy badge under your name in the sidebar user card.
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* ----- Topbar color picker ----- */}
      <div className="border-t border-border pt-5">
        <div className="mb-3">
          <h3 className="text-sm font-semibold text-foreground">Topbar color</h3>
          <p className="text-xs text-muted-foreground">
            Pick a custom background color for the app's topbar. Leave empty to use the default brand navy.
            Light colors automatically flip the topbar icons + text to dark for contrast.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {/*
           * Native color input — provides the system color picker UX
           * (eyedropper on macOS, full palette wheel). We display the
           * value in a sibling text input so the operator can paste hex
           * codes from a brand guide too. Both inputs stay in sync via
           * the same `topbarColor` state.
           */}
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="color"
              value={topbarColor && /^#[0-9a-fA-F]{6}$/.test(topbarColor) ? topbarColor : "#232351"}
              onChange={(e) => setTopbarColor(e.target.value)}
              className="w-12 h-12 rounded-full border border-border cursor-pointer overflow-hidden p-0 bg-transparent"
              aria-label="Topbar color"
            />
            <span className="text-xs text-muted-foreground">Pick</span>
          </label>
          <input
            type="text"
            value={topbarColor ?? ""}
            onChange={(e) => setTopbarColor(e.target.value.trim() || undefined)}
            placeholder="#232351"
            className="h-9 w-32 rounded-full border border-border bg-background px-4 text-xs font-mono text-foreground placeholder:text-muted-foreground outline-none focus:border-brand-icon focus:ring-2 focus:ring-brand-icon/20"
            aria-label="Topbar color hex"
          />
          {topbarColor && (
            <button
              type="button"
              onClick={() => setTopbarColor(undefined)}
              className="text-xs font-semibold text-muted-foreground hover:text-foreground transition-colors"
            >
              Reset to default
            </button>
          )}
          {/* Live preview swatch — same shape as the topbar so the operator can preview before saving. */}
          <div
            className="ml-auto inline-flex items-center gap-2 px-4 py-2 rounded-full border border-border min-w-[160px]"
            style={{ backgroundColor: topbarColor || "hsl(var(--brand-950))" }}
            aria-label="Topbar preview"
          >
            <span className="text-[11px] font-bold uppercase tracking-wider" style={{ color: getPreviewTextColor(topbarColor) }}>
              Preview
            </span>
          </div>
        </div>
      </div>

      {/* ----- Accent color picker -----
           Drives the `--brand-icon` CSS variable at runtime via the
           Layout effect, so every highlight surface in the app follows
           the operator's brand: pills (Subagent toggle, In-app on-state
           badge), sidebar nav icons, the right-panel toggle, voice
           button, sparkle FABs, focus rings, status dots. */}
      <div className="border-t border-border pt-5">
        <div className="mb-3">
          <h3 className="text-sm font-semibold text-foreground">Accent color</h3>
          <p className="text-xs text-muted-foreground">
            The highlight color used across pills, sidebar icons, buttons, and other accents.
            Leave empty to use the default indigo.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="color"
              value={accentColor && /^#[0-9a-fA-F]{6}$/.test(accentColor) ? accentColor : "#5354D8"}
              onChange={(e) => setAccentColor(e.target.value)}
              className="w-12 h-12 rounded-full border border-border cursor-pointer overflow-hidden p-0 bg-transparent"
              aria-label="Accent color"
            />
            <span className="text-xs text-muted-foreground">Pick</span>
          </label>
          <input
            type="text"
            value={accentColor ?? ""}
            onChange={(e) => setAccentColor(e.target.value.trim() || undefined)}
            placeholder="#5354D8"
            className="h-9 w-32 rounded-full border border-border bg-background px-4 text-xs font-mono text-foreground placeholder:text-muted-foreground outline-none focus:border-brand-icon focus:ring-2 focus:ring-brand-icon/20"
            aria-label="Accent color hex"
          />
          {accentColor && (
            <button
              type="button"
              onClick={() => setAccentColor(undefined)}
              className="text-xs font-semibold text-muted-foreground hover:text-foreground transition-colors"
            >
              Reset to default
            </button>
          )}
          {/* Live preview — three of the surfaces that pick up this
              color so the operator sees the effect before saving. */}
          <div className="ml-auto inline-flex items-center gap-2">
            <span
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border"
              style={{
                backgroundColor: accentColor ? `${accentColor}1a` : "hsl(var(--brand-icon) / 0.1)",
                color: accentColor || "hsl(var(--brand-icon))",
                borderColor: accentColor ? `${accentColor}4d` : "hsl(var(--brand-icon) / 0.3)",
              }}
            >
              <span className="inline-block w-1.5 h-1.5 rounded-full" style={{ backgroundColor: accentColor || "hsl(var(--brand-icon))" }} />
              Pill
            </span>
            <span
              className="inline-flex items-center justify-center w-7 h-7 rounded-md text-white"
              style={{ backgroundColor: accentColor || "hsl(var(--brand-icon))" }}
              aria-label="Button preview"
            >
              ✓
            </span>
          </div>
        </div>
      </div>

      {/* Topbar icon colour — manual override for the auto-contrast
          icon/text colour inside the topbar. Layout.tsx normally picks
          black or white via a relative-luminance check on the topbar
          background; this override pins the colour for medium-saturated
          brand colours (purples, teals) where that heuristic misfires
          and leaves the icons unreadable. */}
      <div className="border-t border-border pt-5">
        <div className="mb-3">
          <h3 className="text-sm font-semibold text-foreground">Topbar icon colour</h3>
          <p className="text-xs text-muted-foreground">
            Pins the icon and text colour for the search box and the
            Notes / Inbox / Jobs buttons in the topbar. Leave empty to
            auto-pick black or white based on your topbar colour.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="color"
              value={topbarIconColor && /^#[0-9a-fA-F]{6}$/.test(topbarIconColor) ? topbarIconColor : "#FFFFFF"}
              onChange={(e) => setTopbarIconColor(e.target.value)}
              className="w-12 h-12 rounded-full border border-border cursor-pointer overflow-hidden p-0 bg-transparent"
              aria-label="Topbar icon colour"
            />
            <span className="text-xs text-muted-foreground">Pick</span>
          </label>
          <input
            type="text"
            value={topbarIconColor ?? ""}
            onChange={(e) => setTopbarIconColor(e.target.value.trim() || undefined)}
            placeholder="auto"
            className="h-9 w-32 rounded-full border border-border bg-background px-4 text-xs font-mono text-foreground placeholder:text-muted-foreground outline-none focus:border-brand-icon focus:ring-2 focus:ring-brand-icon/20"
            aria-label="Topbar icon colour hex"
          />
          {topbarIconColor && (
            <button
              type="button"
              onClick={() => setTopbarIconColor(undefined)}
              className="text-xs font-semibold text-muted-foreground hover:text-foreground transition-colors"
            >
              Reset to auto
            </button>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-border pt-5">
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
          : cropFile?.target === "user" ? "Adjust avatar"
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
          else if (cropFile?.target === "user") { setUserAvatarDataUrl(dataUrl); setUserAvatarTouched(true); }
          else if (cropFile?.target === "icon") { setSiteIconDataUrl(dataUrl); setSiteIconTouched(true); }
          else { setLogoDataUrl(dataUrl); setLogoTouched(true); }
          setCropFile(null);
        }}
        onCancel={() => setCropFile(null)}
      />
    </div>
  );
}

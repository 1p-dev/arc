import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, Check, Upload, X } from "lucide-react";
import { AvatarCropDialog } from "@/components/AvatarCropDialog";
import { BrandMark } from "@/components/BrandMark";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useSiteSettings } from "@/contexts/SiteSettingsContext";
import { cn } from "@/lib/utils";

interface BrandingSettingsFormProps {
  className?: string;
  onComplete?: () => void;
  saveLabel?: string;
  showDescriptionField?: boolean;
}

export function BrandingSettingsForm({
  className,
  onComplete,
  saveLabel = "Save branding",
  showDescriptionField = true,
}: BrandingSettingsFormProps) {
  const { settings, update } = useSiteSettings();
  const inputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const [companyName, setCompanyName] = useState(settings.siteName || "Easy");
  const [description, setDescription] = useState(settings.siteDescription || "AI agent orchestration platform");
  const [logoDataUrl, setLogoDataUrl] = useState<string | undefined>(settings.siteLogoDataUrl);
  const [cropFile, setCropFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isDragActive, setIsDragActive] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setCompanyName(settings.siteName || "Easy");
    setDescription(settings.siteDescription || "AI agent orchestration platform");
    setLogoDataUrl(settings.siteLogoDataUrl);
  }, [settings.siteName, settings.siteDescription, settings.siteLogoDataUrl]);

  const handleFile = useCallback((file: File) => {
    if (!file.type.startsWith("image/")) {
      setError("Choose an image file.");
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      setError("Use an image under 10 MB.");
      return;
    }
    setError(null);
    setCropFile(file);
  }, []);

  const handleInputChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) handleFile(file);
    event.target.value = "";
  }, [handleFile]);

  const handleDragEnter = useCallback((event: React.DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    dragDepthRef.current += 1;
    setIsDragActive(true);
  }, []);

  const handleDragLeave = useCallback((event: React.DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setIsDragActive(false);
  }, []);

  const handleDragOver = useCallback((event: React.DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }, []);

  const handleDrop = useCallback((event: React.DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    dragDepthRef.current = 0;
    setIsDragActive(false);
    const file = event.dataTransfer.files[0];
    if (file) handleFile(file);
  }, [handleFile]);

  const handleSave = useCallback(async () => {
    const nextName = companyName.trim() || "Easy";
    const nextDescription = description.trim() || "AI agent orchestration platform";
    setSaving(true);
    setError(null);
    try {
      await update({
        siteName: nextName,
        siteDescription: nextDescription,
        siteLogoDataUrl: logoDataUrl ?? null,
        brandingCompletedAt: settings.brandingCompletedAt || new Date().toISOString(),
      });
      onComplete?.();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "Could not save branding.");
    } finally {
      setSaving(false);
    }
  }, [companyName, description, logoDataUrl, onComplete, settings.brandingCompletedAt, update]);

  const handleRemoveLogo = useCallback(() => {
    if (!window.confirm("Remove the current logo?")) return;
    setLogoDataUrl(undefined);
  }, []);

  const canSave = companyName.trim().length > 0;

  return (
    <div className={cn("space-y-5", className)}>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={handleInputChange}
      />

      <div className="max-w-[500px] space-y-2">
        <div className="text-xs font-medium text-muted-foreground">Preview</div>
        <div className="rounded-lg border border-border bg-background p-4">
          <div className="flex items-start gap-3">
            <BrandMark
              name={companyName}
              logoDataUrl={logoDataUrl}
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

      <div className="flex flex-col gap-5 lg:flex-row lg:items-start">
        <div className="relative h-40 w-40 shrink-0 sm:h-44 sm:w-44 lg:mt-[31px]">
          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            onDrop={handleDrop}
            onDragEnter={handleDragEnter}
            onDragLeave={handleDragLeave}
            onDragOver={handleDragOver}
            className={cn(
              "group relative flex h-full w-full items-center justify-center overflow-hidden rounded-lg border-2 border-dashed bg-background transition-[border-color,box-shadow,background-color] hover:border-primary focus:outline-none focus:ring-1 focus:ring-ring",
              isDragActive
                ? "border-primary bg-primary/10 ring-4 ring-primary/20 shadow-[0_0_0_1px_hsl(var(--primary)/0.45),0_0_32px_hsl(var(--primary)/0.35)]"
                : "border-border shadow-none",
            )}
          >
            {logoDataUrl ? (
              <>
                <img src={logoDataUrl} alt="" className="h-full w-full object-cover" draggable={false} />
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
              <span className="flex flex-col items-center gap-1 text-muted-foreground">
                <Upload className="h-6 w-6" />
                <span className="text-xs font-medium">Logo</span>
              </span>
            )}
          </button>
          {logoDataUrl ? (
            <button
              type="button"
              onClick={handleRemoveLogo}
              className="absolute -right-2 -top-2 flex h-7 w-7 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-sm transition-colors hover:bg-destructive hover:text-destructive-foreground"
              title="Remove logo"
            >
              <X className="h-4 w-4" />
            </button>
          ) : null}
        </div>

        <div className="min-w-0 flex-1 max-w-[500px] space-y-4">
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

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button type="button" onClick={handleSave} disabled={!canSave || saving}>
              <Check className="mr-2 h-4 w-4" />
              {saveLabel}
            </Button>
          </div>
        </div>
      </div>

      {error ? (
        <p className="text-xs text-destructive">{error}</p>
      ) : null}

      <AvatarCropDialog
        file={cropFile}
        title="Adjust logo"
        description="Drag the logo to position it inside the square crop."
        outputType="image/png"
        outputQuality={0.92}
        viewportSize={360}
        onConfirm={(dataUrl) => {
          setLogoDataUrl(dataUrl);
          setCropFile(null);
        }}
        onCancel={() => setCropFile(null)}
      />
    </div>
  );
}

export function BrandingSetupModal({
  onComplete,
  onCancel,
  locked = true,
}: {
  onComplete: () => void;
  onCancel?: () => void;
  locked?: boolean;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !locked) onCancel?.();
      }}
    >
      <DialogContent
        className={cn("max-w-[760px]", locked ? "[&>button]:hidden" : "")}
        onPointerDownOutside={(event) => {
          if (locked) event.preventDefault();
        }}
        onEscapeKeyDown={(event) => {
          if (locked) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>Set your company brand</DialogTitle>
          <DialogDescription>
            This name and logo are used in the sidebar, browser tab, install icons, and sharing preview.
          </DialogDescription>
        </DialogHeader>
        <BrandingSettingsForm
          onComplete={onComplete}
          saveLabel="Continue"
        />
      </DialogContent>
    </Dialog>
  );
}

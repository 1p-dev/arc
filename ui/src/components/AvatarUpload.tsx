/**
 * Avatar upload component.
 *
 * Accepts an image file, opens a crop/reposition dialog, then converts
 * the result to webp and returns the base64 data URL.
 * Used in AgentForge and AgentDetail pages.
 */

import { useCallback, useRef, useState } from "react";
import { Camera, Loader2, X } from "lucide-react";
import { AvatarCropDialog } from "./AvatarCropDialog";

interface AvatarUploadProps {
  /** Current avatar preview URL (data URL, http URL, or undefined). */
  value?: string;
  /** Called with base64 webp data URL when user picks a file. */
  onChange: (dataUrl: string | undefined) => void;
  /** Size of the preview element. */
  size?: number;
  /** Extra class on the outer wrapper. */
  className?: string;
}

export function AvatarUpload({
  value,
  onChange,
  size = 80,
  className = "",
}: AvatarUploadProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [cropFile, setCropFile] = useState<File | null>(null);

  const handleFile = useCallback((file: File) => {
    if (!file.type.startsWith("image/")) {
      setError("Not an image file");
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      setError("File too large (max 10 MB)");
      return;
    }
    setError(null);
    setCropFile(file);
  }, []);

  const handleInputChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) handleFile(file);
    // Reset so same file can be re-selected
    e.target.value = "";
  }, [handleFile]);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    const file = e.dataTransfer.files[0];
    if (file) handleFile(file);
  }, [handleFile]);

  const handleClear = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    onChange(undefined);
    setError(null);
  }, [onChange]);

  const handleCropConfirm = useCallback((dataUrl: string) => {
    setCropFile(null);
    onChange(dataUrl);
  }, [onChange]);

  const handleCropCancel = useCallback(() => {
    setCropFile(null);
  }, []);

  return (
    <div className={className}>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={handleInputChange}
      />
      <div
        onClick={() => inputRef.current?.click()}
        onDrop={handleDrop}
        onDragOver={(e) => e.preventDefault()}
        className="relative group cursor-pointer"
        style={{ width: size, height: size }}
      >
        {value ? (
          <>
            <img
              src={value}
              alt="Avatar"
              className="w-full h-full rounded-2xl object-cover"
            />
            {/* Hover overlay */}
            <div className="absolute inset-0 rounded-2xl bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
              <Camera className="w-5 h-5 text-white" />
            </div>
            {/* Clear button */}
            <button
              onClick={handleClear}
              className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-destructive text-destructive-foreground flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
            >
              <X className="w-3 h-3" />
            </button>
          </>
        ) : (
          <div className="w-full h-full rounded-2xl border-2 border-dashed border-border hover:border-primary transition-colors bg-muted/50 flex flex-col items-center justify-center gap-1">
            <Camera className="w-5 h-5 text-muted-foreground" />
            <span className="text-[10px] text-muted-foreground">Avatar</span>
          </div>
        )}
      </div>
      {error && (
        <p className="text-[11px] text-destructive mt-1 max-w-[120px]">{error}</p>
      )}

      <AvatarCropDialog
        file={cropFile}
        onConfirm={handleCropConfirm}
        onCancel={handleCropCancel}
      />
    </div>
  );
}

import { useCallback, useRef, useState } from "react";
import { Camera, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { AvatarCropDialog } from "@/components/AvatarCropDialog";
import type { GatewayClient } from "@/gateway/client";
import { handleAvatarError } from "@/lib/agentAvatar";
import { agentsMonitor } from "@/monitors/instances";

/** The agent's picture on its Info tab; a click opens the crop dialog when the operator may change it. */
export function AvatarEditable({
  agentId,
  avatarUrl,
  emoji,
  fallback,
  color,
  gw,
  size = "md",
  editable = true,
}: {
  agentId: string;
  avatarUrl?: string;
  emoji?: string;
  fallback: string;
  color: string;
  gw: GatewayClient;
  size?: "md" | "lg";
  editable?: boolean;
}) {
  const sizeClasses = size === "lg"
    ? { box: "w-[136px] h-[136px] rounded-lg", text: "text-8xl leading-none", icon: "w-7 h-7" }
    : { box: "w-16 h-16 rounded-lg", text: "text-4xl leading-none", icon: "w-5 h-5" };
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [cropFile, setCropFile] = useState<File | null>(null);

  const handleFileSelect = useCallback((file: File) => {
    if (!editable || !file.type.startsWith("image/") || !gw) return;
    setCropFile(file);
  }, [editable, gw]);

  const handleCropConfirm = useCallback(async (dataUrl: string) => {
    setCropFile(null);
    if (!gw) return;
    setUploading(true);
    try {
      const res = await gw.request("agent.avatar.upload", { agentId, dataUrl });
      if (res.ok) {
        toast.success("Avatar updated. Refresh may be needed.");
        await agentsMonitor.refresh();
      } else {
        toast.error("Failed to upload avatar.");
      }
    } catch {
      toast.error("Failed to process image.");
    } finally {
      setUploading(false);
    }
  }, [agentId, gw]);

  return (
    <>
      {editable ? <input
        ref={inputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) handleFileSelect(f);
          e.target.value = "";
        }}
      /> : null}
      <div
        className={`relative group shrink-0 ${editable ? "cursor-pointer" : ""}`}
        onClick={editable ? () => inputRef.current?.click() : undefined}
      >
        {avatarUrl ? (
          <img
            src={avatarUrl}
            alt="Avatar"
            onError={handleAvatarError({ id: agentId, name: fallback })}
            className={`${sizeClasses.box} object-cover`}
          />
        ) : (
          <div className={`${sizeClasses.box} ${color} flex items-center justify-center ${sizeClasses.text} font-bold text-foreground/60`}>
            {emoji || fallback}
          </div>
        )}
        {editable ? <div className="absolute inset-0 rounded-lg bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
          {uploading ? (
            <Loader2 className={`${sizeClasses.icon} text-white animate-spin`} />
          ) : (
            <Camera className={`${sizeClasses.icon} text-white`} />
          )}
        </div> : null}
      </div>
      {editable ? <AvatarCropDialog
        file={cropFile}
        onConfirm={handleCropConfirm}
        onCancel={() => setCropFile(null)}
      /> : null}
    </>
  );
}

import { MENU_LOGO_PLATES } from "@/lib/providerLogos";
import { cn } from "@/lib/utils";

/**
 * A provider family's mark in the picker (mock `.logo`: 20px, 6px corners).
 * The brand logo keeps its own colour; a mark that vanishes on the default
 * plate sits on the plate `MENU_LOGO_PLATES` names for it. A family without a
 * logo gets its initial on the muted tone, so the column still lines up.
 */
export function ProviderLogo({
  logo,
  providerId,
  label,
  size = "md",
  title,
}: {
  logo?: string;
  providerId: string;
  label?: string;
  size?: "md" | "sm";
  title?: string;
}) {
  // The mock's corners in pixels: `rounded-md` resolves to the 16px radius
  // token's 14px here, which made a 20px tile nearly round.
  const box = size === "md" ? "h-5 w-5 rounded-[6px]" : "h-4 w-4 rounded-[5px]";
  const plate = MENU_LOGO_PLATES[providerId];
  if (logo) {
    return (
      <span
        aria-hidden={title ? undefined : true}
        title={title}
        className={cn("inline-flex shrink-0 items-center justify-center overflow-hidden", box, plate)}
      >
        <img src={logo} alt="" className="h-full w-full object-contain" />
      </span>
    );
  }
  return (
    <span
      aria-hidden
      className={cn(
        "inline-grid shrink-0 place-items-center bg-muted text-[10px] font-semibold text-muted-foreground",
        box,
      )}
    >
      {(label ?? providerId).charAt(0).toUpperCase()}
    </span>
  );
}

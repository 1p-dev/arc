import { Link, useInRouterContext } from "react-router-dom";
import type { HarnessSettingsFault } from "@/gateway/harnessPool";
import {
  RESTART_IF_IT_KEEPS_HAPPENING,
  settingsFaultAction,
  settingsFaultTitle,
} from "@/pages/admin/harnesses/harness-settings-fault-words";
import { harnessPath } from "@/pages/admin/harnesses/model";

export type HarnessWithoutPool = { id: string; label: string; fault: HarnessSettingsFault };

/**
 * The harnesses whose pool isn't known, because their saved settings are damaged or can't be read. Said under every
 * pool's Used by: listing one as a user of any pool, the Default Pool included, would be a guess.
 */
export function HarnessesWithoutPool({ harnesses }: { harnesses: readonly HarnessWithoutPool[] }) {
  const inRouter = useInRouterContext();
  const linkClass = "underline underline-offset-4 hover:text-foreground";
  return (
    <>
      {harnesses.map(({ id, label, fault }) => (
        <p key={id} className="text-xs text-muted-foreground" data-used-by-harness-fault={id}>
          {`${settingsFaultTitle(label, fault, true)}, so ${label} isn't listed under any pool. `}
          {inRouter ? (
            <Link to={harnessPath(id)} className={linkClass}>
              {settingsFaultAction(fault, true)}
            </Link>
          ) : (
            <a href={harnessPath(id)} className={linkClass}>
              {settingsFaultAction(fault, true)}
            </a>
          )}
          {fault.state === "unavailable" ? `. ${RESTART_IF_IT_KEEPS_HAPPENING}` : "."}
        </p>
      ))}
    </>
  );
}

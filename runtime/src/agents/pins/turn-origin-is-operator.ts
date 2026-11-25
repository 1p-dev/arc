/**
 * Whether a turn's origin is the operator's, as `pins`, the `compaction` tool, the context notices and the tools
 * offered to an empty decision judge it (`sessions/message-origin.ts`). The origin is read once when the turn's run
 * starts (`agents/turn-origin.ts`) and is the stamp of the message that started it, carried across every session the
 * work passed through, so a turn descended from a contact's, a hook's, a scheduled job's, an app's or another
 * instance's turn is outside. A turn with no stamp, and a run this process does not hold, is outside too.
 *
 * NEVER FOR REACH. It reads the origin alone, so a system entry whose origin only its chat's door gave (`doorDefault`)
 * still passes: such an entry may still pin or compact as before. Whether a turn may drive a coding harness or reach
 * the operator's computers is the inside rule's, `insideTurnDrives` (`agents/tools/policy/operator-devices.ts`), which
 * refuses those marks. The two may differ because pins and compaction reach nothing outside the session (Bram's
 * ruling 1 on #208); `agents/pins/turn-origin-is-operator.guard.test.ts` keeps this out of every reach path.
 *
 * Its own module so a reader that only needs the rule, such as the context notices deciding whether to suggest
 * pinning, does not load the pins tool and its service (`tools/pins-tool.ts`).
 */
import { isInsideOrigin } from "../../sessions/message-origin.js";
import { readRunTurnOrigin } from "../turn-origin.js";

export function turnOriginIsOperator(runId: string | undefined): boolean {
  return isInsideOrigin(readRunTurnOrigin(runId).origin);
}

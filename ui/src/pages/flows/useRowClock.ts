import { useEffect, useState } from "react";

/** A clock for the rows: each second while something runs, else each minute. */
export function useRowClock(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), ticking ? 1000 : 60_000);
    return () => clearInterval(id);
  }, [ticking]);
  return now;
}

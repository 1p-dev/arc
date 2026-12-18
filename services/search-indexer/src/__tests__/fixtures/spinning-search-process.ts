// A stand-in search process for search-runner tests: the query "spin" holds the CPU
// forever, the way a runaway SQLite statement does; any other query answers at once.
import fs from "node:fs";

const pidFile = process.env.SPIN_PID_FILE;

// A process that dies while booting, like one that cannot open the index.
if (process.env.SPIN_EXIT_ON_START === "1") {
  process.exit(1);
}

process.on("message", (message: { id: number; request: { query: string } }) => {
  if (message.request.query === "spin") {
    if (pidFile) {
      fs.writeFileSync(pidFile, String(process.pid));
    }
    for (;;) {
      // Busy, never yielding: only a kill ends this.
    }
  }
  if (message.request.query === "disconnect-spin") {
    // Drops the channel mid-search but stays alive, holding the CPU: the window between
    // a dying process closing its channel and its exit event, held open.
    process.removeAllListeners("disconnect");
    process.disconnect();
    if (pidFile) {
      fs.writeFileSync(pidFile, String(process.pid));
    }
    // Let the event loop close the channel, then hold the CPU without exiting.
    setTimeout(() => {
      for (;;) {
        // Busy, never yielding.
      }
    }, 50);
    return;
  }
  if (message.request.query === "throw") {
    process.send!({ id: message.id, ok: false, error: "no such column: d.nope" });
    return;
  }
  process.send!({ id: message.id, ok: true, body: JSON.stringify({ hits: [], query: message.request.query }) });
});

if (process.env.SPIN_NEVER_READY !== "1") {
  process.send!({ ready: true });
}

process.on("disconnect", () => process.exit(0));

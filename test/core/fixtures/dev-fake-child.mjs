// A stand-in for tsx watch (or Vite) in the `npm run dev` integration test: logs each stop signal it
// gets, takes 1.5 s to stop gracefully after the first (as the server saving its state), and logs
// "stopped" when done. Its log: one JSON line per event, appended to argv[3], tagged argv[2].
// argv[4] "by-signal": once stopped it dies of the signal it got (as Vite does on SIGINT/SIGTERM: its
// wrapper then exits 130/143), instead of exiting 0.
import fs from "node:fs";

const [name, log, how] = process.argv.slice(2);
const write = (event) => fs.appendFileSync(log, `${JSON.stringify({ name, pid: process.pid, ppid: process.ppid, event })}\n`);
write("start");
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"]) {
  process.on(signal, () => {
    write(`signal ${signal}`);
    if (stopping) return;
    stopping = true;
    setTimeout(() => {
      write("stopped");
      if (how !== "by-signal") process.exit(0);
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    }, 1500);
  });
}
setInterval(() => {}, 1000);

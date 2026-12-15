// A stand-in for tsx watch (or Vite) in the `npm run dev` integration test: logs each stop signal it
// gets, takes 1.5 s to stop gracefully after the first (as the server saving its state), and logs
// "stopped" when done. Its log: one JSON line per event, appended to argv[3], tagged argv[2].
import fs from "node:fs";

const [name, log] = process.argv.slice(2);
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
      process.exit(0);
    }, 1500);
  });
}
setInterval(() => {}, 1000);

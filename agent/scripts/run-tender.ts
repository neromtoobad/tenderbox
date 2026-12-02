// run-tender.ts: run one tender from the terminal and print every step as it happens.
//   npm run tender -- "500 printed kraft coffee bags with our logo, needed within 2 weeks"
import { runTender, bus, explorer, type Tender } from "../src/tender.js";

const brief = process.argv.slice(2).join(" ") || "500 printed kraft coffee bags with our logo, resealable, needed within 2 weeks";
let printed = 0;
const t0 = Date.now();
bus.on("tender", (t: Tender) => {
  for (; printed < t.log.length; printed++) {
    const l = t.log[printed];
    const s = ((l.t - t0) / 1000).toFixed(0).padStart(4);
    console.log(`${s}s  ${l.actor.padEnd(20)} ${l.ok === false ? "✗ " : ""}${l.text}${l.tx ? `\n        ${explorer(l.tx)}` : ""}`);
  }
  if (t.status === "awarded" || t.status === "cancelled" || t.status === "failed") {
    console.log(`\nstatus: ${t.status}  tender ${t.id}`);
    if (t.error) console.log(`error: ${t.error}`);
    setTimeout(() => process.exit(t.status === "awarded" ? 0 : 1), 500);
  }
});
await runTender(brief);

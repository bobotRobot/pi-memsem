// Measure lever 3 before shipping it: run buildLearningsBlock over real
// assistant text from keeper sessions, then ask what share of the sentences it
// picks carry a concrete hook (path, command, identifier, number). A filter that
// raises quality but empties most blocks is not a win.
//
//   node scripts/measure-concrete.mjs [sessionsToScan]
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { buildLearningsBlock } from "../extensions/engram-writer.ts";

const SESS = join(homedir(), ".pi", "agent", "sessions");
const CONCRETE = [
  /[\w./-]+\.(?:py|ts|tsx|js|mjs|json|sh|md|sql|yml|yaml|toml|css|html)\b/i,
  /\b[\w-]+\/[\w./-]+/,
  /\b(?:SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER)\b/i,
  /`[^`]+`/,
  /\b[A-Z_]{3,}\b/,
  /\b\d+(?:[.,]\d+)?/,
  /\b[\w-]+\(\)/,
];
const hasConcrete = (s) => CONCRETE.some((re) => re.test(s));

const turns = [];
for (const dir of readdirSync(SESS).filter((d) => d.toLowerCase().includes("keeper"))) {
  const full = join(SESS, dir);
  for (const file of readdirSync(full)) {
    if (!file.endsWith(".jsonl")) continue;
    let lastUser = "";
    for (const line of readFileSync(join(full, file), "utf8").split("\n")) {
      if (!line.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry.type !== "message") continue;
      const msg = entry.message;
      if (msg?.role === "user") {
        const content = msg.content;
        lastUser =
          typeof content === "string"
            ? content
            : Array.isArray(content)
              ? content
                  .map((part) => (part?.type === "text" && typeof part.text === "string" ? part.text : ""))
                  .filter(Boolean)
                  .join("\n")
              : "";
      }
      if (msg?.role !== "assistant") continue;
      const content = msg.content;
      const text = Array.isArray(content)
        ? content
            .map((part) => (part?.type === "text" && typeof part.text === "string" ? part.text : ""))
            .filter(Boolean)
            .join("\n")
        : "";
      if (text.trim()) turns.push({ text, lastUser });
    }
  }
}

let blocks = 0;
let bullets = 0;
let concreteBullets = 0;
let blocksAllConcrete = 0;
const examples = [];

for (const turn of turns) {
  const block = buildLearningsBlock(turn.text, turn.lastUser);
  if (!block) continue;
  blocks += 1;
  const picked = block
    .split("\n")
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2));
  if (picked.length === 0) continue;
  bullets += picked.length;
  const ok = picked.filter(hasConcrete);
  concreteBullets += ok.length;
  if (ok.length === picked.length) blocksAllConcrete += 1;
  if (examples.length < 6) examples.push({ picked, ok: ok.length });
}

const pct = (a, b) => (b === 0 ? "0%" : `${Math.round((100 * a) / b)}%`);
console.log(`assistant turns scanned: ${turns.length}`);
console.log(`turns that produce a block: ${blocks}`);
console.log(`bullets picked: ${bullets}`);
console.log(`  carrying a concrete hook: ${concreteBullets} (${pct(concreteBullets, bullets)})`);
console.log(`  blocks where every bullet is concrete: ${blocksAllConcrete} (${pct(blocksAllConcrete, blocks)})`);
console.log();
console.log("sample blocks and how many of their bullets are concrete:");
for (const e of examples) {
  console.log(`  ${e.ok}/${e.picked.length}`);
  for (const b of e.picked.slice(0, 3)) {
    console.log(`    ${hasConcrete(b) ? "+" : "-"} ${b.replace(/\s+/g, " ").slice(0, 110)}`);
  }
}

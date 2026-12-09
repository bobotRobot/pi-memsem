// Compare policies for lever 3 (require a concrete hook) before shipping one:
//
//   asis      — score only, what ships today
//   prefer    — concrete sentences gain a point, so a tie resolves toward them
//   hard      — a sentence with no concrete hook is never picked
//
// The question each answers is different: `prefer` reorders, `hard` refuses.
// A refusal rate that empties most blocks is not a quality gain, so this counts
// both the concrete share and how often a block survives at all.
//
//   node scripts/measure-policy.mjs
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
      const textOf = (content) =>
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content
                .map((part) => (part?.type === "text" && typeof part.text === "string" ? part.text : ""))
                .filter(Boolean)
                .join("\n")
            : "";
      if (msg?.role === "user") lastUser = textOf(msg.content);
      if (msg?.role !== "assistant") continue;
      const text = textOf(msg.content);
      if (text.trim()) turns.push({ text, lastUser });
    }
  }
}

// The shipped block tells us which sentences survived scoring, with the request
// already folded in. Strip that suffix so the policy comparison is apples to apples.
const bulletsOf = (block) =>
  block
    .split("\n")
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2).replace(/ \(запрос: .*\)$/u, ""));

const scored = [];
for (const turn of turns) {
  const block = buildLearningsBlock(turn.text, turn.lastUser);
  if (!block) continue;
  const bullets = bulletsOf(block);
  if (bullets.length === 0) continue;
  scored.push(bullets);
}

const policies = {
  asis: (bullets) => bullets,
  prefer: (bullets) =>
    [...bullets].sort((a, b) => Number(hasConcrete(b)) - Number(hasConcrete(a))),
  // Hard refusal, but a block that lost every bullet keeps its single best
  // sentence rather than vanishing: a turn with only narration still says
  // something about what the session was doing.
  hybrid: (bullets) => {
    const solid = bullets.filter(hasConcrete);
    return solid.length > 0 ? solid : bullets.slice(0, 1);
  },
  hard: (bullets) => bullets.filter(hasConcrete),
};

const pct = (a, b) => (b === 0 ? "0%" : `${Math.round((100 * a) / b)}%`);
console.log(`blocks from real turns: ${scored.length}`);
const baseBullets = scored.reduce((a, b) => a + b.length, 0);
console.log(`bullets offered: ${baseBullets}`);
console.log();
console.log("policy   blocks kept   bullets   concrete share   first bullet concrete   avg bullets/block");

for (const [name, apply] of Object.entries(policies)) {
  let kept = 0;
  let total = 0;
  let concrete = 0;
  let firstConcrete = 0;
  for (const bullets of scored) {
    const out = apply(bullets);
    if (out.length === 0) continue;
    kept += 1;
    total += out.length;
    concrete += out.filter(hasConcrete).length;
    if (hasConcrete(out[0])) firstConcrete += 1;
  }
  console.log(
    `${name.padEnd(8)} ${String(kept).padStart(11)} ${String(total).padStart(9)} ${pct(concrete, total).padStart(15)} ${pct(firstConcrete, kept).padStart(22)} ${(total / kept).toFixed(2).padStart(13)}`,
  );
}

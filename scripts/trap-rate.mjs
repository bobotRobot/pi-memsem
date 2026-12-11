// The one metric that decides whether the recall hook worked: of the actions it
// watches, what share still ends blocked?
//
// Why this and not "did a hint appear": a live run on 2026-12-09 showed the hint
// reaching the model and being used. Delivery is proved. What is not proved is
// that the agent stops walking into the same guard, and that is the whole point of
// the feature, so it is the only thing measured here.
//
// The baseline lives in src/baseline.ts with the cutoff, so this report and the
// code that produces hints cannot disagree about the mark.
//
//   node --experimental-strip-types scripts/trap-rate.mjs
//   node --experimental-strip-types scripts/trap-rate.mjs --project keeper
import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { BASELINE, MARK, sideOf } from "../src/baseline.ts";

const SESS = join(homedir(), ".pi", "agent", "sessions");
const argv = process.argv.slice(2);
const projArg = argv.indexOf("--project");
const only = projArg >= 0 ? (argv[projArg + 1] ?? "").toLowerCase() : "";

// The actions the recall hook watches, as the hook itself matches them.
const WATCHED = [
  // Commit-shaped prose is common here (probes parse git calls, prompts quote them), so
  // the commit test is a function rather than a regex that matches anywhere.
  { name: "git commit/merge", test: (c) => isRealCommit(c) },
  { name: "git push", test: /\bgit\s+push\b/ },
  { name: "psql", test: /\b(?:psql|pg_dump|pg_restore)\b/ },
  { name: "install", test: /\b(?:pip|poetry|uv|npm|pnpm|yarn)\s+(?:install|add|i)\b/ },
  { name: "tests", test: /\b(?:pytest|jest|vitest)\b|python\s+-m\s+pytest/ },
];

/**
 * Whether a command really commits, as opposed to merely mentioning a commit.
 *
 * The naive `\bgit\s+commit\b` test counted the probes written while measuring this:
 * `python - <<'PY'` blocks that parse git calls, `pi -p "... git commit ..."` prompts and
 * `git commit --dry-run`, which never reaches a guard. That inflated one keeper run from
 * 32 real commits to 50 and put five non-commits in the blocked list, so a filter here is
 * the difference between counting behaviour and counting prose about behaviour.
 */
const NESTED = /<<'?(?:PY|EOF|JS)'?|\bpi\s+(?:-p|-ne)\b|\bnode\s+-e\b|\bpython(?:3)?\s+-c\b/;

function isRealCommit(command) {
  if (/--dry-run\b/.test(command)) return false;
  // `git commit` must start a command, optionally after a `cd ... &&` prefix.
  const at = /(?:^|\n|&&|;|\|)\s*(?:cd\s+[^&;\n]+\s*&&\s*)?git\s+commit\b/.exec(command);
  if (at === null) return false;
  // A heredoc or a `-e` script that merely contains the words is not a commit.
  const nested = NESTED.exec(command);
  return nested === null || nested.index > at.index;
}
const watchOf = (command) =>
  WATCHED.find((w) => (typeof w.test === "function" ? w.test(command) : w.test.test(command))) ?? null;

const buckets = {
  before: { calls: 0, blocked: 0, byAction: new Map() },
  after: { calls: 0, blocked: 0, byAction: new Map() },
  unknown: { calls: 0, blocked: 0, byAction: new Map() },
};

const note = (bucket, action, blocked) => {
  bucket.calls += 1;
  if (blocked) bucket.blocked += 1;
  const cur = bucket.byAction.get(action) ?? { calls: 0, blocked: 0 };
  cur.calls += 1;
  if (blocked) cur.blocked += 1;
  bucket.byAction.set(action, cur);
};

for (const dir of readdirSync(SESS)) {
  if (only && !dir.toLowerCase().includes(only)) continue;
  const full = join(SESS, dir);
  // The sessions directory holds stray files next to the project directories
  // (.pi-subagents-fork-cleanup), and readdirSync on one throws ENOTDIR.
  try {
    if (!statSync(full).isDirectory()) continue;
  } catch {
    continue;
  }
  for (const file of readdirSync(full)) {
    if (!file.endsWith(".jsonl")) continue;
    let messages;
    try {
      messages = readFileSync(join(full, file), "utf8")
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .flatMap((line) => {
          try {
            return [JSON.parse(line)];
          } catch {
            return [];
          }
        });
    } catch {
      continue;
    }
    const flat = messages
      .filter((entry) => entry.type === "message" && entry.message)
      .map((entry) => ({ message: entry.message, at: entry.timestamp }));

    for (let i = 0; i < flat.length; i += 1) {
      const { message, at } = flat[i];
      if (message.role !== "assistant") continue;
      for (const block of message.content ?? []) {
        if (!block || block.type !== "toolCall") continue;
        const command = block.arguments?.command ?? block.arguments?.code;
        if (typeof command !== "string") continue;
        const watch = watchOf(command);
        if (!watch) continue;

        // A call counts as blocked when its own result says so. Pi skips the
        // `tool_result` for a blocked call, so the next two entries are enough —
        // looking further risks attributing an unrelated failure to this call.
        let blocked = false;
        for (let j = i + 1; j < Math.min(i + 3, flat.length); j += 1) {
          const next = flat[j].message;
          if (next.role !== "toolResult") continue;
          const text = (next.content ?? [])
            .map((part) => (typeof part?.text === "string" ? part.text : ""))
            .join(" ");
          blocked = /\bBLOCKED\b|Direct commits? to|protected branch/.test(text);
          break;
        }
        note(buckets[sideOf(at)], watch.name, blocked);
      }
    }
  }
}

const pct = (a, b) => (b === 0 ? "—" : `${Math.round((100 * a) / b)}%`);

console.log(`mark: ${MARK} (pi-memsem 0.6.0, recall hook on tool_call)`);
console.log(`scope: ${only || "all projects"}`);
console.log();
console.log("bucket   watched calls   blocked   rate");
for (const key of ["before", "after"]) {
  const b = buckets[key];
  console.log(
    `${key.padEnd(8)} ${String(b.calls).padStart(13)} ${String(b.blocked).padStart(9)} ${pct(b.blocked, b.calls).padStart(6)}`,
  );
}
console.log();

const after = buckets.after;
if (after.calls === 0) {
  console.log("Nothing after the mark yet — the hook shipped today, so this report");
  console.log("has no signal until new sessions accumulate. Come back after a week");
  console.log("of real commits; the prompt cannot be judged on zero calls.");
} else {
  console.log("by action, after the mark:");
  for (const [name, cur] of [...after.byAction].sort((a, b) => b[1].calls - a[1].calls)) {
    console.log(`  ${name.padEnd(18)} ${String(cur.calls).padStart(3)} calls, ${cur.blocked} blocked (${pct(cur.blocked, cur.calls)})`);
  }
  console.log();
  // Compare like with like. The baseline is `git commit` only, so the verdict
  // must come from `git commit` only: an all-actions rate mixes in psql and test
  // runs that hardly ever trip a guard, which drags the average down and would
  // report success from arithmetic rather than from behaviour.
  const commits = after.byAction.get("git commit/merge") ?? { calls: 0, blocked: 0 };
  console.log(`baseline at the mark: ${BASELINE.commitsBlocked}/${BASELINE.commits} = ${BASELINE.blockRatePct}% (git commit only)`);
  if (commits.calls === 0) {
    console.log("no git commits after the mark yet — nothing to compare");
  } else {
    const rate = (100 * commits.blocked) / commits.calls;
    let verdict;
    if (rate < BASELINE.blockRatePct - 5) verdict = "below the baseline: the hook is helping";
    else if (rate > BASELINE.blockRatePct + 5) verdict = "above the baseline: the hook is not stopping the blocks";
    else verdict = "within 5 points of the baseline: not enough signal to call it";
    console.log(`now: ${commits.blocked}/${commits.calls} = ${pct(commits.blocked, commits.calls)} — ${verdict}`);
    console.log(`all watched actions together: ${pct(after.blocked, after.calls)} (not comparable to the baseline)`);
  }
}

if (buckets.unknown.calls > 0) {
  console.log();
  console.log(`uncounted (no parseable timestamp): ${buckets.unknown.calls} calls, ${buckets.unknown.blocked} blocked`);
}

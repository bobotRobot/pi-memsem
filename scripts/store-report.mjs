// Store report: what the Engram warehouse actually holds, and which part of it
// search ever reaches. Read-only, zero dependencies.
//
// Why this exists: the protocol measurement showed where memory is *called*,
// not whether what it returns is worth calling for. These are the questions
// that decide the second half:
//
//   1. shape    — what the store is made of, and how much can be updated
//   2. coverage — how much of it any logged search has ever surfaced
//   3. head     — when a row was opened, where in the list was it
//   4. echo     — does the writer store the question alongside the answer
//   5. reuse    — is a question ever asked twice
//   6. substance— do the findings carry anything actionable
//
// Every number is derived from ~/.engram/engram.db and the search log, so each
// run is reproducible rather than a hand count.
//
//   node scripts/store-report.mjs            # all sections
//   node scripts/store-report.mjs coverage   # one section
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DB = process.env.ENGRAM_DATA_DIR
  ? join(process.env.ENGRAM_DATA_DIR, "engram.db")
  : join(homedir(), ".engram", "engram.db");
const CACHE = process.env.MEMSEM_CACHE_DIR ?? join(homedir(), ".pi", "agent", "cache", "memsem");
const LOG = join(CACHE, "search-log.jsonl");
const SESS = join(homedir(), ".pi", "agent", "sessions");

const db = new DatabaseSync(DB, { readOnly: true });

const readJsonl = (path) =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });

const log = readJsonl(LOG);

// The writer emits the request as the first "## Key Learnings" bullet, and
// Engram saves each bullet as its own observation, so every captured turn
// stores one row that only restates the question.
const isEcho = (row) => /^Запрос:/i.test((row.content ?? "").trim());
const isSubstantive = (row) => !isEcho(row) && (row.content ?? "").length >= 80;

const pct = (part, whole) => (whole === 0 ? "0%" : `${Math.round((100 * part) / whole)}%`);

const keeperLog = log.filter(
  (rec) => (rec.cwd ?? "").toLowerCase().includes("keeper") && rec.ids?.length,
);

const loadRows = (ids) => {
  if (!ids.length) return new Map();
  const placeholders = ids.map(() => "?").join(",");
  return new Map(
    db
      .prepare(`select id, type, project, topic_key, title, content from observations where id in (${placeholders})`)
      .all(...ids)
      .map((row) => [row.id, row]),
  );
};

const orderedResults = (rec) => {
  const rows = loadRows(rec.ids);
  return rec.ids.map((id) => rows.get(id)).filter(Boolean);
};

function shape() {
  const rows = db
    .prepare(
      `select id, type, project, topic_key, length(content) len, revision_count rev
       from observations where deleted_at is null`,
    )
    .all();
  const keeper = rows.filter((r) => r.project === "keeper");
  const totalChars = keeper.reduce((a, r) => a + r.len, 0);
  const withTopic = keeper.filter((r) => r.topic_key);

  console.log("== shape ==");
  console.log(`keeper observations: ${keeper.length}, ${totalChars} chars`);
  console.log(`  with a topic_key (updatable in place): ${withTopic.length} (${pct(withTopic.length, keeper.length)})`);

  const byType = new Map();
  for (const r of keeper) {
    const t = byType.get(r.type) ?? { n: 0, chars: 0, topic: 0 };
    t.n += 1;
    t.chars += r.len;
    if (r.topic_key) t.topic += 1;
    byType.set(r.type, t);
  }
  console.log("  type                 n    %chars  topic_key  avg chars");
  for (const [type, t] of [...byType.entries()].sort((a, b) => b[1].chars - a[1].chars).slice(0, 8)) {
    console.log(
      `  ${type.padEnd(18)} ${String(t.n).padStart(4)} ${pct(t.chars, totalChars).padStart(7)} ${pct(t.topic, t.n).padStart(10)} ${String(Math.round(t.chars / t.n)).padStart(9)}`,
    );
  }
  console.log();
}

function coverage() {
  const seen = new Set();
  for (const rec of log) for (const id of rec.ids ?? []) seen.add(id);

  const keeper = db
    .prepare("select id, type from observations where deleted_at is null and project='keeper'")
    .all();
  const surfaced = keeper.filter((r) => seen.has(r.id));

  console.log("== coverage ==");
  console.log(`searches logged: ${log.length}`);
  console.log(`keeper observations: ${keeper.length}`);
  const slots = log.reduce((a, rec) => a + (rec.ids?.length ?? 0), 0);
  console.log(`  ever returned by any logged search: ${surfaced.length} (${pct(surfaced.length, keeper.length)})`);
  console.log(`  result slots handed out in total: ${slots}`);
  console.log(`  share of slots that found a NEW row: ${pct(surfaced.length, slots)}`);
  console.log(`  never returned: ${keeper.length - surfaced.length}`);
  // Low coverage is mostly arithmetic: `searches x limit` rows is the ceiling on
  // distinct rows ever seen, so this compares observation against that ceiling
  // rather than against the whole store.
  console.log(
    `  ceiling for ${log.length} searches at ~${Math.round(slots / Math.max(log.length, 1))} rows each was ${slots} rows`,
  );

  const byType = new Map();
  for (const r of keeper) {
    const t = byType.get(r.type) ?? { n: 0, seen: 0 };
    t.n += 1;
    if (seen.has(r.id)) t.seen += 1;
    byType.set(r.type, t);
  }
  console.log("  type                 n  surfaced  share");
  for (const [type, t] of [...byType.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 6)) {
    console.log(`  ${type.padEnd(18)} ${String(t.n).padStart(4)} ${String(t.seen).padStart(9)} ${pct(t.seen, t.n).padStart(6)}`);
  }
  console.log();
}

function head() {
  const opened = new Set();
  for (const dir of readdirSync(SESS).filter((d) => d.toLowerCase().includes("keeper"))) {
    const full = join(SESS, dir);
    for (const file of readdirSync(full)) {
      if (!file.endsWith(".jsonl")) continue;
      for (const line of readFileSync(join(full, file), "utf8").split("\n")) {
        if (!line.trim()) continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
        for (const block of entry.message.content ?? []) {
          if (block?.type === "toolCall" && block?.name === "memory_get") {
            const id = Number(block.arguments?.id);
            if (Number.isInteger(id)) opened.add(id);
          }
        }
      }
    }
  }

  const positions = [];
  for (const rec of keeperLog) {
    const at = rec.ids.findIndex((id) => opened.has(id));
    if (at >= 0) positions.push(at + 1);
  }
  if (positions.length === 0) {
    console.log("== head ==\nno memory_get calls found in keeper sessions\n");
    return;
  }

  const sorted = [...positions].sort((a, b) => a - b);
  const inTop3 = positions.filter((p) => p <= 3).length;
  console.log("== head ==");
  console.log(`searches whose result was opened with memory_get: ${positions.length} of ${keeperLog.length}`);
  console.log(`  opened row sat at position 1: ${positions.filter((p) => p === 1).length}`);
  console.log(`  in the top 3: ${inTop3} (${pct(inTop3, positions.length)})`);
  console.log(`  median position: ${sorted[Math.floor(sorted.length / 2)]}, worst: ${Math.max(...positions)}`);
  console.log();
}

function echo() {
  let withEcho = 0;
  let echoRows = 0;
  let totalRows = 0;
  let top1Now = 0;
  let top1WithoutEcho = 0;

  for (const rec of keeperLog) {
    const ordered = orderedResults(rec);
    if (ordered.length === 0) continue;
    totalRows += ordered.length;
    const echoes = ordered.filter(isEcho).length;
    echoRows += echoes;
    if (echoes > 0) withEcho += 1;
    if (isSubstantive(ordered[0])) top1Now += 1;
    const firstReal = ordered.find((row) => !isEcho(row));
    if (firstReal && isSubstantive(firstReal)) top1WithoutEcho += 1;
  }

  const n = keeperLog.length;
  console.log("== echo ==");
  console.log(`logged keeper searches: ${n}`);
  console.log(`  rows that only restate a question: ${echoRows} of ${totalRows} (${pct(echoRows, totalRows)})`);
  console.log(`  searches containing at least one: ${withEcho} (${pct(withEcho, n)})`);
  console.log(`  top-1 substantive as shipped:       ${top1Now} (${pct(top1Now, n)})`);
  console.log(`  top-1 substantive if echoes dropped: ${top1WithoutEcho} (${pct(top1WithoutEcho, n)})`);
  console.log();
}

function reuse() {
  const prompts = db
    .prepare(
      `select session_id, content from user_prompts
       where content is not null and length(content) > 25 order by rowid`,
    )
    .all();
  const keeperSessions = new Set(
    db
      .prepare("select distinct session_id from observations where project='keeper' and deleted_at is null")
      .all()
      .map((r) => r.session_id),
  );
  const stop = new Set(
    "как что это для все его или при над без про через чтобы если когда надо нужно можно есть был была были было тоже ещё уже".split(" "),
  );
  const tokens = (text) =>
    new Set(
      text
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .split(" ")
        .filter((w) => w.length >= 4 && !stop.has(w)),
    );

  const keeper = prompts
    .filter((p) => keeperSessions.has(p.session_id))
    .map((p) => ({ text: p.content, tokens: tokens(p.content) }));

  let repeated = 0;
  for (let i = 0; i < keeper.length; i += 1) {
    const a = keeper[i];
    if (a.tokens.size < 3) continue;
    for (let j = 0; j < i; j += 1) {
      const b = keeper[j];
      if (b.tokens.size === 0) continue;
      let shared = 0;
      for (const word of a.tokens) if (b.tokens.has(word)) shared += 1;
      const jaccard = shared / (a.tokens.size + b.tokens.size - shared);
      if (jaccard >= 0.5) {
        repeated += 1;
        break;
      }
    }
  }

  console.log("== reuse ==");
  console.log(`keeper prompts (len>25): ${keeper.length}`);
  console.log(`  restating an earlier prompt (jaccard>=0.5): ${repeated} (${pct(repeated, keeper.length)})`);
  console.log();
}

const CONCRETE = [
  /[\w./-]+\.(?:py|ts|tsx|js|mjs|json|sh|md|sql|yml|yaml|toml|css|html)\b/i,
  /\b[\w-]+\/[\w./-]+/,
  /\b(?:SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER)\b/i,
  /`[^`]+`/,
  /\b[A-Z_]{3,}\b/,
  /\b\d+(?:[.,]\d+)?/,
  /\b[\w-]+\(\)/,
];

function substance() {
  const rows = db
    .prepare("select content from observations where type='passive' and deleted_at is null")
    .all();
  const concrete = rows.filter((r) => CONCRETE.some((re) => re.test(r.content ?? ""))).length;
  console.log("== substance ==");
  console.log(`passive rows: ${rows.length}`);
  console.log(`  carry a path, command, identifier or number: ${concrete} (${pct(concrete, rows.length)})`);
  console.log();
}

const SECTIONS = { shape, coverage, head, echo, reuse, substance };
const only = process.argv[2];
for (const [name, run] of Object.entries(SECTIONS)) {
  if (!only || only === name) run();
}

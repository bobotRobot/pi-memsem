/**
 * Engram writer: turn the end of an agent run into one observation.
 *
 * Why this exists: `POST /observations/passive` only extracts facts from a
 * "## Key Learnings" section. Measured on a sandbox store — raw tool output and
 * plain prose both return `{"extracted":0}`, a three-bullet section returns
 * `{"extracted":3,"saved":3}`. gentle-engram's `tool_execution_end` posts raw
 * tool output there, so after 770 sessions no observation had `tool_name` set.
 * The transport, dedupe and versioning already work; what was missing is
 * content selection, which is this extension's only job.
 *
 * Modes live in `~/.engram/capture-spool/mode`:
 *   off  - do nothing
 *   dry  - append the block to spool.jsonl, send nothing (default)
 *   on   - send, then append the result to spool.jsonl
 * Secrets are redacted before truncation: a secret cut in half is no longer
 * matched by any pattern. This is a convenience filter, not a secret scanner.
 *
 * This file ships inside the pi-memsem package. It used to live alone in
 * `~/.pi/agent/extensions/`, where only one machine ever had it — so every
 * other host installed the search half of the memory and reported
 * `findings: 0`, which silently degrades the session link to "newest
 * observations" instead of "the findings of the session whose prompt matched".
 * Keep exactly one copy: a second copy writes every finding twice.
 */

import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const SPOOL_DIR = join(homedir(), ".engram", "capture-spool");
const MODE_FILE = join(SPOOL_DIR, "mode");
const SPOOL_FILE = join(SPOOL_DIR, "spool.jsonl");
const LOG_FILE = join(SPOOL_DIR, "writer.log");
const PROJECTS_FILE = join(SPOOL_DIR, "projects");

const MAX_BULLETS = 5;
const MAX_BULLET_CHARS = 400;
const MAX_BLOCK_CHARS = 3000;
const MIN_BLOCK_CHARS = 120;
const MIN_CANDIDATE_CHARS = 40;

// What makes a finding reusable: a path, a command, an identifier or a number.
// A sentence without one describes the conversation, not the work.
const CONCRETE = [
  /[\w./-]+\.(?:py|ts|tsx|js|mjs|json|sh|md|sql|yml|yaml|toml|css|html)\b/i,
  /\b[\w-]+\/[\w./-]+/,
  /\b(?:SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER)\b/i,
  /`[^`]+`/,
  /\b[A-Z_]{3,}\b/,
  /\b\d+(?:[.,]\d+)?/,
  /\b[\w-]+\(\)/,
];

const isConcrete = (sentence: string): boolean => CONCRETE.some((re) => re.test(sentence));

const MARKERS = [
  /реш(ил|ен|ени)/i, /выясн/i, /итог/i, /готово/i, /проверен/i, /не работа/i,
  /причин/i, /вердикт/i, /осталось/i, /дальше/i, /следующ/i, /вывод/i,
  /оказал/i, /закрыт/i, /нельзя/i, /нужно/i, /находк/i, /проблем/i,
];

// Mid-turn narration reads as a finding but reports an intention, not a result.
// No \b anywhere: JavaScript's word boundary is ASCII-only, so \bпроверяю never
// matches Cyrillic and this list was inert until 0.5.1 — measured, every one of
// these sentences slipped through as a finding. Letter lookarounds do the job.
const NARRATION = [
  // A bare "теперь/сейчас" is not narration on its own — "теперь он проверяет dist"
  // reports a result. Only the verb list decides; this pattern was a false positive.
  /(?:^|[^\p{L}])(?:проверяю|проверяем|пишу|пишем|делаю|делаем|меняю|меняем|переключаю|переключаем|запускаю|запускаем|смотрю|смотрим|чиню|чиним|иду|идём|беру|берём|попробую|начинаю|приступаю)(?![\p{L}])/iu,
];

const SECRET_PATTERNS: RegExp[] = [
  /<private>[\s\S]*?<\/private>/gi,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bghp_[A-Za-z0-9]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{12,}/gi,
  /\b(api[_-]?key|access[_-]?token|secret|password|passwd|pwd)\s*[:=]\s*["']?[^\s"',;]{8,}/gi,
];

export function redactSecrets(value: string): string {
  let out = value;
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, "[REDACTED]");
  return out;
}

function letterRatio(line: string): number {
  const letters = line.replace(/[^\p{L}]/gu, "").length;
  return line.length === 0 ? 0 : letters / line.length;
}

function candidates(text: string): string[] {
  const lines = text.split(/\n+/);
  const out: string[] = [];
  // Lines inside a fenced block are quoted output, not prose. Observed live: a pasted
  // "1267  Запрос: …" line from a bash result became a bullet of its own.
  let inFence = false;
  for (const raw of lines) {
    if (/^\s*```/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const line = raw
      .replace(/^\s*(?:[-*•>]|\d+[.)])\s+/, "")
      .replace(/\*\*/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (line.length < MIN_CANDIDATE_CHARS) continue;
    // Structure, not content: headings, table rows, box drawings and code.
    if (/^#{1,6}\s/.test(line)) continue;
    if (line.includes("|") || line.includes("│") || line.includes("```")) continue;
    if (letterRatio(line) < 0.6) continue;
    for (const sentence of line.split(/(?<=[.!?…])\s+/)) {
      const s = sentence.trim();
      if (s.length >= MIN_CANDIDATE_CHARS) out.push(s.slice(0, MAX_BULLET_CHARS));
    }
  }
  return out;
}

function score(sentence: string): number {
  let hits = 0;
  for (const marker of MARKERS) if (marker.test(sentence)) hits += 1;
  // The store is Russian; an English sentence is usually pasted output, not a finding.
  const letters = sentence.replace(/[^\p{L}]/gu, "").length;
  const cyrillic = sentence.replace(/[^\u0400-\u04FF]/g, "").length;
  if (letters > 0 && cyrillic / letters > 0.5) hits += 1;
  for (const pattern of NARRATION) if (pattern.test(sentence)) hits -= 1;
  // A lead-in ending with a colon introduces the next bullet instead of saying anything.
  if (sentence.endsWith(":") && sentence.length < 120) hits -= 1;
  return hits - (sentence.length > 320 ? 1 : 0);
}

function key(sentence: string): string {
  return sentence.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "").slice(0, 60);
}

function assistantTexts(messages: unknown): string[] {
  if (!Array.isArray(messages)) return [];
  const out: string[] = [];
  for (const entry of messages) {
    const message = entry as { role?: string; content?: unknown };
    if (message?.role !== "assistant") continue;
    const content = message.content;
    let text = "";
    if (typeof content === "string") text = content;
    else if (Array.isArray(content)) {
      text = content
        .map((part) => {
          const p = part as { type?: string; text?: unknown };
          return p?.type === "text" && typeof p.text === "string" ? p.text : "";
        })
        .filter(Boolean)
        .join("\n");
    }
    if (text.trim()) out.push(text);
  }
  return out;
}

function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const p = part as { type?: string; text?: unknown };
      return p?.type === "text" && typeof p.text === "string" ? p.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

// The request is what a later session will most likely repeat, so it belongs in the
// block: measured on 43 real keeper turns, findings alone were found from their own
// prompt at top-1 0.07, because a vague request shares no words with a terse finding.
function lastUserText(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i] as { role?: string; content?: unknown };
    if (message?.role !== "user") continue;
    const text = textOfContent(message.content).trim();
    if (text) return text;
  }
  return undefined;
}

function requestLineFor(request: string): string | null {
  const clean = redactSecrets(request).replace(/\s+/g, " ").trim();
  if (clean.length < 10) return null;
  return clean.slice(0, 200);
}

export function buildLearningsBlock(text: string, request?: string): string | null {
  const cleaned = redactSecrets(text).replace(/\r/g, "");
  if (!cleaned.trim()) return null;

  const pool = candidates(cleaned);
  if (pool.length === 0) return null;

  const seen = new Set<string>();
  const unique: string[] = [];
  for (const sentence of pool) {
    const k = key(sentence);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    unique.push(sentence);
  }

  const ranked = unique
    .map((sentence, index) => ({ sentence, index, score: score(sentence) }))
    .sort((a, b) => b.score - a.score || a.index - b.index);

  let picked = ranked.filter((r) => r.score > 0).slice(0, MAX_BULLETS);
  if (picked.length === 0) picked = ranked.slice(0, 2).filter((r) => r.sentence.length >= 60);
  if (picked.length === 0) return null;

  // Lever 3: a finding that names nothing (no path, command, identifier or
  // number) is talk about the dialogue, which matches a later question lexically
  // while answering nothing. Measured over 23586 bullets from 13507 real keeper
  // turns: as shipped only 63% carried such a hook. Refusing all of them lifts
  // that to 100% but drops 30% of blocks entirely, so a block that loses every
  // bullet keeps one sentence instead of vanishing (78% concrete, no block lost).
  const solid = picked.filter((r) => isConcrete(r.sentence));
  if (solid.length > 0) picked = solid;
  else picked = picked.slice(0, 1);

  picked.sort((a, b) => a.index - b.index);

  // The request goes into the first bullet rather than its own line. Engram
  // saves each bullet as a separate observation, so a standalone request line
  // became a row that only restates the question: measured on 195 logged keeper
  // results, 16 (8%) were such rows, and dropping them lifts a substantive
  // top-1 from 83% to 97%. Folding it in keeps the words that make a terse
  // finding findable from a vague prompt (top-1 0.07 without them) without
  // paying a whole row for them.
  const requestLine = request ? requestLineFor(request) : null;
  const head = "## Key Learnings";
  const bullets = picked.map((r) => r.sentence);
  if (requestLine) bullets[0] = `${bullets[0]} (запрос: ${requestLine})`;
  let block = `${head}\n${bullets.map((b) => `- ${b}`).join("\n")}`;
  if (block.length > MAX_BLOCK_CHARS) {
    block = block.slice(0, MAX_BLOCK_CHARS);
    const lastBreak = block.lastIndexOf("\n");
    if (lastBreak > 0) block = block.slice(0, lastBreak);
  }
  return block.length >= MIN_BLOCK_CHARS ? block : null;
}

type Binding = { sessionId: string; project: string };

function binding(ctx: ExtensionContext): Binding {
  const cwd = typeof ctx.cwd === "string" ? ctx.cwd : "";
  const runtimeId = ctx.sessionManager.getSessionId();
  const fallback: Binding = { sessionId: runtimeId, project: basename(cwd.replace(/[\\/]+$/, "")) };
  let branch: unknown[] = [];
  try {
    branch = ctx.sessionManager.getBranch() as unknown[];
  } catch {
    return fallback;
  }
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i] as { type?: string; customType?: string; data?: unknown };
    if (entry?.type !== "custom" || entry.customType !== "engram-effective-session") continue;
    const data = entry.data as { runtimeID?: string; effectiveID?: string; project?: string } | undefined;
    if (data?.runtimeID !== runtimeId) continue;
    if (typeof data.effectiveID !== "string") continue;
    if (data.effectiveID !== runtimeId && !data.effectiveID.startsWith(`${runtimeId}:resume:`)) continue;
    return { sessionId: data.effectiveID, project: data.project || fallback.project };
  }
  return fallback;
}

// One mode switch and one store are global, so a project allow-list is the only
// per-project knob the experiment needs: capture keeper, leave tmp/banbook alone.
// Missing file or only comments means "every project".
function allowedProjects(): Set<string> | null {
  try {
    const names = readFileSync(PROJECTS_FILE, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"));
    return names.length > 0 ? new Set(names) : null;
  } catch {
    return null;
  }
}

function mode(): "off" | "dry" | "on" {
  try {
    const value = readFileSync(MODE_FILE, "utf8").trim().toLowerCase();
    if (value === "off" || value === "on" || value === "dry") return value;
  } catch {
    // no mode file yet: stay dry, never write to the live store by accident
  }
  return "dry";
}

function ensureDir(): void {
  try {
    mkdirSync(SPOOL_DIR, { recursive: true });
  } catch {
    // the spool is diagnostic; a failure must not break the agent run
  }
}

function append(file: string, line: string): void {
  ensureDir();
  try {
    appendFileSync(file, `${line}\n`);
  } catch {
    // same as ensureDir: never fail the run over diagnostics
  }
}

function baseUrl(): string {
  const port = process.env.ENGRAM_PORT?.trim() || "7437";
  return `http://127.0.0.1:${port}`;
}

type PostResult = {
  ok: boolean;
  status: number;
  extracted?: number;
  saved?: number;
  duplicates?: number;
  error?: string;
};

async function postLearnings(b: Binding, block: string, cwd: string): Promise<PostResult> {
  const url = `${baseUrl()}/observations/passive`;
  const body = JSON.stringify({
    session_id: b.sessionId,
    content: block,
    project: b.project,
    source: "pi-writer",
  });
  const attempt = async (): Promise<PostResult> => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(5000),
    });
    const text = await response.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // non-JSON error page: keep the raw text as the error
    }
    return {
      ok: response.ok,
      status: response.status,
      extracted: typeof parsed.extracted === "number" ? parsed.extracted : undefined,
      saved: typeof parsed.saved === "number" ? parsed.saved : undefined,
      duplicates: typeof parsed.duplicates === "number" ? parsed.duplicates : undefined,
      error: response.ok ? undefined : String(parsed.error ?? text).slice(0, 200),
    };
  };

  const first = await attempt();
  if (first.ok || first.status !== 404 || !(first.error ?? "").includes("session not found")) return first;

  // The daemon tracks sessions separately from the agent runtime; register once
  // and retry, otherwise a session gentle-engram never registered stays silent.
  const registered = await fetch(`${baseUrl()}/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: b.sessionId,
      project: b.project,
      directory: cwd,
      ownership_mode: "project_owned",
    }),
    signal: AbortSignal.timeout(5000),
  });
  if (!registered.ok) return { ...first, error: `register failed: ${registered.status}` };
  return attempt();
}

export default function engramWriter(pi: ExtensionAPI) {
  const sent = new Set<string>();

  pi.on("agent_end", async (event, ctx) => {
    const current = mode();
    if (current === "off") return;

    const texts = assistantTexts((event as { messages?: unknown }).messages);
    const last = texts[texts.length - 1] ?? "";
    const block = buildLearningsBlock(last, lastUserText((event as { messages?: unknown }).messages));
    if (!block) return;

    const b = binding(ctx);
    const allow = allowedProjects();
    if (allow && !allow.has(b.project)) return;
    const eventId = createHash("sha1").update(`${b.sessionId}|${block}`).digest("hex").slice(0, 16);
    if (sent.has(eventId)) return;
    sent.add(eventId);

    const record: Record<string, unknown> = {
      ts: new Date().toISOString(),
      eventId,
      mode: current,
      sessionId: b.sessionId,
      project: b.project,
      chars: block.length,
      block,
    };

    if (current === "dry") {
      append(SPOOL_FILE, JSON.stringify(record));
      return;
    }

    try {
      const result = await postLearnings(b, block, ctx.cwd);
      append(SPOOL_FILE, JSON.stringify({ ...record, result }));
      if (!result.ok) {
        append(LOG_FILE, `${record.ts} post failed ${result.status} ${result.error ?? ""}`);
        sent.delete(eventId);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      append(SPOOL_FILE, JSON.stringify({ ...record, result: { ok: false, error: message } }));
      append(LOG_FILE, `${record.ts} transport ${message}`);
      sent.delete(eventId);
    }
  });

  pi.registerCommand("engram-writer", {
    description: "Show capture mode and the last spooled block",
    handler: async (_args, ctx) => {
      const current = mode();
      let last: string | undefined;
      try {
        const lines = readFileSync(SPOOL_FILE, "utf8").trim().split("\n");
        last = lines[lines.length - 1];
      } catch {
        last = undefined;
      }
      if (!last) {
        ctx.ui.notify(`engram-writer: mode=${current}, spool empty`, "info");
        return;
      }
			let parsed: { chars?: number; block?: string; mode?: string };
			try {
				parsed = JSON.parse(last) as { chars?: number; block?: string; mode?: string };
			} catch {
				ctx.ui.notify(`engram-writer: mode=${current}, spool line is not valid JSON`, "info");
				return;
			}
			const preview = (parsed.block ?? "").split("\n").slice(0, 3).join("\n");
      ctx.ui.notify(
        `engram-writer: mode=${current} last=${parsed.mode} chars=${parsed.chars}\n${preview}`,
        "info",
      );
    },
  });
}

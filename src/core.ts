/**
 * The ranker, with no side effects beyond a local prompt index.
 *
 * Why it looks like this: measured on a frozen copy of a real store (2 156
 * observations), bm25 over content words answered 74% of 85 real questions,
 * and the embeddings answered 63% at a worse top-1, so nothing here needs a
 * model. What the vector index could not do, the session link did: matching the
 * prompt that started a session and then offering that session's findings took
 * "found in the top 5" from 0.56 to 0.85 on the same cases.
 *
 * The rules are deliberately plain SQL over Engram's own tables. Engram's
 * schema is not a public API, so every query here is guarded: a missing table
 * degrades to "no results", never to an exception in the middle of a turn.
 */

import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, appendFileSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export const POOL = 50;
/** bm25 hits that always stay on top; the link fills in behind them. */
export const LINK_HEAD = 3;
/** findings pulled per matched session. */
export const PER_SESSION = 4;

const STOPWORDS = new Set(
	`и в во не что он на я с со как а то все она так его но да ты к у же вы за бы по
	только ее мне было вот от меня еще нет о из ему теперь когда даже ну вдруг ли если уже или
	ни быть был него до вас нибудь опять уж вам ведь там потом себя ничего ей может они тут где
	есть надо ней для мы тебя их чем была сам чтоб без будто чего раз тоже себе под будет ж тогда
	кто этот того потому этого какой совсем ним здесь этом один почти мой тем чтобы нее сейчас
	были куда зачем всех никогда можно при наконец два об другой хоть после над больше тот через
	эти нас про всего них какая много разве три эту моя впрочем хорошо свою этой перед иногда лучше
	чуть том нельзя такой им более всегда конечно всю между это будешь нужно этот та те тот
	также такие каких кроме теперь просто именно ведь да нет`
		.split(/\s+/)
		.filter(Boolean),
);

export type Mode = "link" | "bm25";

export interface Hit {
	id: number;
	via: "fts" | "link";
}

export interface Paths {
	store: string;
	cache: string;
}

export function resolvePaths(env: NodeJS.ProcessEnv = process.env): Paths {
	const dataDir = env.ENGRAM_DATA_DIR || join(homedir(), ".engram");
	const cache = env.MEMSEM_CACHE_DIR || join(homedir(), ".pi", "agent", "cache", "memsem");
	return { store: join(dataDir, "engram.db"), cache };
}

/**
 * The project a directory belongs to, read without the daemon.
 *
 * Same rule Engram applies, in the same order: an explicit `.engram/config.json`,
 * then the basename of the repository root, then the directory's own basename. It is
 * deliberately shallow — getting it wrong means a search that quietly looks in the
 * wrong project — so a caller that already asked the daemon should prefer that answer.
 *
 * A worktree is the trap here. `git worktree add` puts a *file* named `.git` in the
 * worktree root holding `gitdir: D:/projects/keeper/.git/worktrees/keeper-ui`, and the
 * worktree's own directory is named after the branch (`keeper-ui`, `keeper-core`).
 * Taking `basename(current)` therefore invents a project that was never created: on
 * 2026-12-11 the store held 2441 rows under `keeper` and 0 under `keeper-ui` and
 * `keeper-core`, so every pre-action recall fired from a worktree searched an empty
 * project and found nothing. The name has to come from the main repository — the part
 * of the gitdir path before `.git/worktrees/` — not from the directory we stand in.
 */
export function projectFor(cwd: string, env: NodeJS.ProcessEnv = process.env): string | null {
	const explicit = env.ENGRAM_PROJECT?.trim();
	if (explicit) return explicit;
	let current = cwd;
	for (let depth = 0; depth < 24; depth += 1) {
		const config = join(current, ".engram", "config.json");
		if (existsSync(config)) {
			try {
				const parsed: unknown = JSON.parse(readFileSync(config, "utf8"));
				const name = (parsed as { project_name?: unknown })?.project_name;
				if (typeof name === "string" && name.trim()) return name.trim();
			} catch {
				// An unreadable config is not a project name; keep walking up.
			}
		}
		// A directory named `.git` is a normal clone; only a *file* carries a worktree
		// pointer, and reading a directory with readFileSync throws EISDIR.
		if (existsSync(join(current, ".git")) && !statSync(join(current, ".git")).isDirectory()) {
			const main = mainRepoOf(readFileSync(join(current, ".git"), "utf8"));
			if (main !== null) return basename(main).toLowerCase() || null;
		}
		if (existsSync(join(current, ".git"))) return basename(current).toLowerCase() || null;
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return basename(cwd).toLowerCase() || null;
}

/**
 * The main repository a worktree points at, from the contents of its `.git` file.
 *
 * Returns null for anything that is not a worktree pointer, so a plain directory or
 * a `.git` directory keeps the old behaviour. Kept tolerant on purpose: the value is
 * a Windows path with forward slashes here (`D:/projects/keeper/.git/worktrees/x`),
 * and matching either separator means the same code works on a host without the quirk.
 */
export function mainRepoOf(pointer: string): string | null {
	const match = /^gitdir:\s*(.+?)\s*$/m.exec(pointer);
	if (match === null) return null;
	const gitdir = match[1].replace(/\\/g, "/");
	const cut = gitdir.indexOf("/.git/worktrees/");
	if (cut <= 0) return null;
	return gitdir.slice(0, cut);
}

export function openStore(path: string): DatabaseSync | null {
	if (!existsSync(path)) return null;
	return new DatabaseSync(path, { readOnly: true });
}

/** Content words of a question. `\p{L}` rather than `\w`: `\w` is ASCII, and on
 *  a Russian store that turns every query into a handful of Latin fragments. */
export function words(text: string): string[] {
	const found = text.toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) ?? [];
	return found.filter((w) => !STOPWORDS.has(w));
}

function matchExpr(query: string): string | null {
	const ws = words(query);
	if (ws.length === 0) return null;
	return ws.map((w) => `"${w.replace(/"/g, '""')}"`).join(" OR ");
}

/** bm25 candidates, in Engram's own order. */
export function ftsCandidates(db: DatabaseSync, query: string, limit = POOL): number[] {
	const match = matchExpr(query);
	if (!match) return [];
	try {
		const rows = db
			.prepare(
				"select rowid as id from observations_fts where observations_fts match ? order by rank limit ?",
			)
			.all(match, limit) as { id: number }[];
		return rows.map((r) => r.id);
	} catch {
		return [];
	}
}

function keepProject(db: DatabaseSync, ids: number[], project?: string): number[] {
	if (!project || ids.length === 0) return ids;
	try {
		// The id list travels as one bound JSON parameter: building an IN (?,?,?) from
		// the ids would be SQL assembled from data, and a pool of 50 makes it long.
		const rows = db
			.prepare(
				"select o.id from observations o join json_each(?) j on o.id = j.value" +
					" where o.project = ?",
			)
			.all(JSON.stringify(ids), project) as { id: number }[];
		const keep = new Set(rows.map((r) => r.id));
		return ids.filter((id) => keep.has(id));
	} catch {
		return ids;
	}
}

function openSidecar(cacheDir: string): DatabaseSync | null {
	try {
		mkdirSync(cacheDir, { recursive: true });
		const db = new DatabaseSync(join(cacheDir, "prompts.db"));
		// Two Pi sessions may index at once; wait rather than fail a search.
		db.exec("pragma busy_timeout=5000");
		db.exec(
			"create virtual table if not exists prompts_fts using fts5(content, session_id unindexed)",
		);
		return db;
	} catch {
		return null;
	}
}

/** Copy prompts the sidecar has not seen. Runs on every search; usually zero rows. */
export function syncPrompts(store: DatabaseSync, sidecar: DatabaseSync): number {
	try {
		const last =
			(sidecar.prepare("select coalesce(max(rowid), 0) as m from prompts_fts").get() as {
				m: number;
			}).m ?? 0;
		const rows = store
			.prepare("select id, content, session_id from user_prompts where id > ? order by id")
			.all(last) as { id: number; content: string | null; session_id: string | null }[];
		if (rows.length === 0) return 0;
		const insert = sidecar.prepare(
			"insert into prompts_fts(rowid, content, session_id) values (?, ?, ?)",
		);
		sidecar.exec("begin");
		try {
			for (const r of rows) insert.run(r.id, r.content ?? "", r.session_id ?? "");
			sidecar.exec("commit");
		} catch {
			sidecar.exec("rollback");
			return 0;
		}
		return rows.length;
	} catch {
		return 0;
	}
}

/** Sessions whose stored prompts answer this question best. */
export function promptSessions(
	sidecar: DatabaseSync,
	query: string,
	want = 3,
): string[] {
	const match = matchExpr(query);
	if (!match) return [];
	try {
		const rows = sidecar
			.prepare(
				"select session_id from prompts_fts where prompts_fts match ? order by rank limit ?",
			)
			.all(match, want * 4) as { session_id: string | null }[];
		const out: string[] = [];
		for (const r of rows) {
			if (r.session_id && !out.includes(r.session_id)) out.push(r.session_id);
			if (out.length >= want) break;
		}
		return out;
	} catch {
		return [];
	}
}

/**
 * Newest findings of the matched sessions, findings first.
 *
 * Order matters and was measured: plain recency loses the paraphrase cases,
 * because a finding written at the end of a session rarely shares words with
 * the question. `type = 'passive'` is exactly what the capture writer produces,
 * and putting those first took found@5 from 0.70 to 0.85 on the writer cases.
 * Re-ranking the same rows by bm25 was tried and lost (0.50): a paraphrase
 * cannot be found by a lexical pass.
 */
export function linkedObservations(
	store: DatabaseSync,
	sidecar: DatabaseSync,
	query: string,
	project?: string,
	per = PER_SESSION,
): number[] {
	const sessions = promptSessions(sidecar, query);
	if (sessions.length === 0) return [];
	const out: number[] = [];
	for (const sid of sessions) {
		try {
			const sql =
				"select id from observations where session_id = ? and deleted_at is null" +
				(project ? " and project = ?" : "") +
				" order by (type = 'passive') desc, id desc limit ?";
			const params: (string | number)[] = project ? [sid, project, per] : [sid, per];
			const rows = store.prepare(sql).all(...params) as { id: number }[];
			for (const r of rows) out.push(r.id);
		} catch {
			// A session with no readable rows is not an error, it is a miss.
		}
	}
	return out;
}

/**
 * The answer order.
 *
 * `link` keeps bm25's first three rows untouched — the first answer never gets
 * worse — then offers the matched session's findings, then the rest of bm25.
 * Measured: lost@5 one case out of 122, gained@5 fifty; nothing changes at @3.
 */
export function rankIds(
	store: DatabaseSync,
	sidecar: DatabaseSync | null,
	query: string,
	limit: number,
	mode: Mode = "link",
	project?: string,
): Hit[] {
	const pool = Math.max(limit * 5, POOL);
	const lexical = keepProject(store, ftsCandidates(store, query, pool), project);
	if (mode === "bm25" || !sidecar) {
		return lexical.slice(0, limit).map((id) => ({ id, via: "fts" as const }));
	}

	const head = lexical.slice(0, LINK_HEAD);
	const seen = new Set(head);
	const hits: Hit[] = head.map((id) => ({ id, via: "fts" as const }));
	for (const id of linkedObservations(store, sidecar, query, project)) {
		if (seen.has(id)) continue;
		hits.push({ id, via: "link" });
		seen.add(id);
	}
	for (const id of lexical.slice(LINK_HEAD)) {
		if (seen.has(id)) continue;
		hits.push({ id, via: "fts" });
		seen.add(id);
	}
	return hits.slice(0, limit);
}

export interface ResultRow {
	id: number;
	via: "fts" | "link";
	project: string | null;
	type: string;
	title: string;
	snippet: string;
}

export interface SearchResult {
	results: ResultRow[];
	keywordMatch: boolean;
	note?: string;
}

export function search(
	store: DatabaseSync,
	sidecar: DatabaseSync | null,
	query: string,
	limit = 5,
	mode: Mode = "link",
	project?: string,
): SearchResult {
	const hits = rankIds(store, sidecar, query, limit, mode, project);
	const rows: ResultRow[] = [];
	for (const hit of hits) {
		try {
			const row = store
				.prepare(
					"select id, project, type, title, content from observations where id = ? and deleted_at is null",
				)
				.get(hit.id) as
				| { id: number; project: string | null; type: string; title: string; content: string }
				| undefined;
			if (!row) continue;
			const body = (row.content ?? "").replace(/\s+/g, " ").trim();
			rows.push({
				id: row.id,
				via: hit.via,
				project: row.project,
				type: row.type,
				title: row.title,
				snippet: body.length > 400 ? body.slice(0, 400) + "…" : body,
			});
		} catch {
			// Skip a row that vanished between ranking and reading.
		}
	}
	if (rows.length === 0) {
		return { results: [], keywordMatch: false, note: `nothing found for ${JSON.stringify(query)}` };
	}
	const keywordMatch = rows.some((r) => r.via === "fts");
	return {
		results: rows,
		keywordMatch,
		note: keywordMatch
			? undefined
			: "no keyword match: these are session neighbours, verify before relying",
	};
}

export interface Stats {
	store: string;
	cache: string;
	observations: number;
	findings: number;
	prompts: number;
	promptsIndexed: number;
}

export function stats(store: DatabaseSync, sidecar: DatabaseSync | null, paths: Paths): Stats {
	const count = (sql: string, ...params: (string | number)[]): number => {
		try {
			const row = store.prepare(sql).get(...params) as { n: number } | undefined;
			return row?.n ?? 0;
		} catch {
			return 0;
		}
	};
	let promptsIndexed = 0;
	try {
		promptsIndexed =
			(sidecar?.prepare("select count(*) as n from prompts_fts").get() as { n: number })?.n ?? 0;
	} catch {
		promptsIndexed = 0;
	}
	return {
		store: paths.store,
		cache: paths.cache,
		observations: count("select count(*) as n from observations where deleted_at is null"),
		findings: count(
			"select count(*) as n from observations where deleted_at is null and type = 'passive'",
		),
		prompts: count("select count(*) as n from user_prompts"),
		promptsIndexed,
	};
}

/**
 * One line per search, so the honest paraphrase testset can be built later from
 * what people actually asked. Local file, no network; a failed write must never
 * cost an answer.
 */
export function logSearch(
	cacheDir: string,
	entry: {
		query: string;
		mode: string;
		limit: number;
		ids: number[];
		ms: number;
		/** Which project the search was scoped to, so the log can be replayed honestly. */
		project?: string | null;
	},
): void {
	try {
		mkdirSync(cacheDir, { recursive: true });
		const line = JSON.stringify({
			ts: new Date().toISOString().slice(0, 19),
			cwd: process.cwd(),
			query: entry.query,
			mode: entry.mode,
			limit: entry.limit,
			project: entry.project ?? null,
			ids: entry.ids,
			ms: Math.round(entry.ms * 10) / 10,
		});
		appendFileSync(join(cacheDir, "search-log.jsonl"), line + "\n", "utf8");
	} catch {
		// Logging is a convenience, never a dependency.
	}
}

export function openSidecarFor(cacheDir: string): DatabaseSync | null {
	return openSidecar(cacheDir);
}

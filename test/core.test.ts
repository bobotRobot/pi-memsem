/**
 * Tests for the ranker, on a synthetic store shaped like Engram's.
 *
 * The fixture is deliberately small and synthetic: the real testsets contain
 * real user prompts and stay in the private measurement repo. What these tests
 * pin down is the behaviour the measurements selected — bm25 decides the first
 * three rows, the session link fills in behind, a paraphrase still arrives, and
 * a store without the FTS table degrades instead of throwing.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	ftsCandidates,
	linkedObservations,
	promptSessions,
	rankIds,
	search,
	stats,
	syncPrompts,
	words,
	openSidecarFor,
	projectFor,
	mainRepoOf,
	resolvePaths,
} from "../src/core.ts";

test("a worktree resolves to the main repository, not to its branch directory", () => {
	// `git worktree add` names the directory after the branch and writes a `.git` *file*
	// holding the pointer. Reading only the basename invented projects `keeper-ui` and
	// `keeper-core`, which held 0 rows, so every pre-action recall fired from a worktree
	// searched an empty project. The store has 2441 rows under `keeper`.
	assert.equal(
		mainRepoOf("gitdir: D:/projects/keeper/.git/worktrees/keeper-ui"),
		"D:/projects/keeper",
	);
	// Backslashes are the same path on this host, and a host without worktrees must not
	// be affected at all.
	assert.equal(
		mainRepoOf("gitdir: D:\\projects\\keeper\\.git\\worktrees\\keeper-core"),
		"D:/projects/keeper",
	);
	assert.equal(mainRepoOf("not a pointer"), null);
	assert.equal(mainRepoOf("gitdir: D:/projects/keeper/.git"), null);
});

test("projectFor keeps a plain repository and falls back to the directory name", () => {
	// A normal clone still resolves by its own name; only worktrees change.
	assert.equal(projectFor("D:/projects/keeper"), "keeper");
	assert.equal(projectFor("D:/projects/keeper/src"), "keeper");
	assert.equal(projectFor("C:/Users/rt"), "rt", "a non-repository keeps the old fallback");
});
import { TOOLS, buildRequest } from "../src/tools.ts";

const OBS = [
	// id, session, type, title, content, project
	[1, "s1", "feature", "Карта: экран настроек", "Экран настроек карты отделён от холста", "p1"],
	[2, "s2", "decision", "Бэкап базы", "Резервное копирование базы в две зарубежные службы", "p2"],
	[3, "s1", "session_summary", "Session summary", "Продолжили работу над картой", "p1"],
	[10, "s1", "passive", "Кольцо фокуса", "Кнопкам добавлено кольцо фокуса", "p1"],
	[11, "s1", "passive", "Мёртвый ховер", "Правило ховера совпадало с цветом покоя", "p1"],
] as const;

const PROMPTS = [
	[1, "s1", "продолжим работу над картой"],
	[2, "s2", "сделай резервное копирование бд"],
] as const;

function buildStore(opts: { fts?: boolean } = {}): { dir: string; db: DatabaseSync; path: string } {
	const dir = mkdtempSync(join(tmpdir(), "memsem-"));
	const path = join(dir, "engram.db");
	const db = new DatabaseSync(path);
	db.exec(`
		create table observations (
			id integer primary key,
			session_id text not null,
			type text not null,
			title text,
			content text,
			project text,
			deleted_at text
		);
		create table user_prompts (
			id integer primary key,
			session_id text,
			content text
		);
	`);
	const insObs = db.prepare(
		"insert into observations (id, session_id, type, title, content, project) values (?, ?, ?, ?, ?, ?)",
	);
	for (const row of OBS) insObs.run(...row);
	const insPrompt = db.prepare(
		"insert into user_prompts (id, session_id, content) values (?, ?, ?)",
	);
	for (const row of PROMPTS) insPrompt.run(...row);
	if (opts.fts !== false) {
		db.exec("create virtual table observations_fts using fts5(title, content)");
		const insFts = db.prepare("insert into observations_fts (rowid, title, content) values (?, ?, ?)");
		for (const row of OBS) insFts.run(row[0], row[3], row[4]);
	}
	return { dir, db, path };
}

function withStore(
	opts: { fts?: boolean },
	fn: (ctx: { dir: string; db: DatabaseSync; sidecar: DatabaseSync | null }) => void,
): void {
	const { dir, db } = buildStore(opts);
	const sidecar = openSidecarFor(join(dir, "cache"));
	try {
		if (sidecar) syncPrompts(db, sidecar);
		fn({ dir, db, sidecar });
	} finally {
		db.close();
		sidecar?.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

test("words keeps Cyrillic content words and drops stopwords", () => {
	const w = words("продолжим работу над картой, и ещё 5 шагов");
	assert.deepEqual(w, ["продолжим", "работу", "картой", "ещё", "шагов"]);
	assert.deepEqual(words("и в на"), []);
	assert.deepEqual(words("ab cd"), []);
});

test("bm25 finds the row that shares content words", () => {
	withStore({}, ({ db }) => {
		const ids = ftsCandidates(db, "резервное копирование базы");
		assert.equal(ids[0], 2);

		const nothing = ftsCandidates(db, "совершенно другой запрос про лифт");
		assert.deepEqual(nothing, []);
	});
});

test("the prompt link finds the session, and its findings follow bm25's head", () => {
	withStore({}, ({ db, sidecar }) => {
		assert.ok(sidecar);
		const question = "продолжим работу над картой";

		const lexical = ftsCandidates(db, question, 50);
		assert.ok(lexical.length > 0);

		const sessions = promptSessions(sidecar, question);
		assert.deepEqual(sessions, ["s1"]);

		const linked = linkedObservations(db, sidecar, question);
		assert.deepEqual(linked.slice(0, 2), [11, 10], "findings first, newest first");

		const hits = rankIds(db, sidecar, question, 5);
		// Contract: bm25's own list is a prefix, the link only fills in behind it.
		// Here bm25 has a single candidate, so the link starts at position 2.
		const headLen = Math.min(3, lexical.length);
		assert.deepEqual(
			hits.slice(0, headLen).map((h) => h.id),
			lexical.slice(0, headLen),
			"bm25 stays a prefix, untouched",
		);
		const linkRows = hits.filter((h) => h.via === "link").map((h) => h.id);
		assert.ok(linkRows.includes(11), "the paraphrase lands in the answer by session, not by words");
	});
});

test("bm25 mode never returns a link row", () => {
	withStore({}, ({ db, sidecar }) => {
		const hits = rankIds(db, sidecar, "продолжим работу над картой", 8, "bm25");
		assert.ok(hits.length > 0);
		assert.ok(hits.every((h) => h.via === "fts"));
	});
});

test("a store without the FTS table degrades to no results", () => {
	withStore({ fts: false }, ({ db, sidecar }) => {
		assert.deepEqual(ftsCandidates(db, "резервное копирование"), []);
		// The prompt index is independent of observations_fts, so the link still
		// answers — with nothing but session neighbours, which the payload must say.
		const result = search(db, sidecar, "резервное копирование", 5);
		assert.ok(result.results.length > 0);
		assert.ok(result.results.every((r) => r.via === "link"));
		assert.equal(result.keywordMatch, false);
		assert.match(result.note ?? "", /verify before relying/);
	});
});

test("search reports how many rows came from the link, and the project filter holds", () => {
	withStore({}, ({ db, sidecar }) => {
		const result = search(db, sidecar, "продолжим работу над картой", 5);
		assert.ok(result.results.length > 0);
		assert.equal(result.keywordMatch, true);
		assert.ok(result.results.some((r) => r.via === "link"));
		assert.ok(result.results.every((r) => r.snippet.length <= 401));

		const onlyP2 = search(db, sidecar, "резервное копирование базы", 5, "link", "p2");
		assert.ok(onlyP2.results.every((r) => r.project === "p2"));
	});
});

test("prompt sync is incremental and idempotent", () => {
	withStore({}, ({ db, sidecar }) => {
		assert.ok(sidecar);
		assert.equal(syncPrompts(db, sidecar), 0, "second run has nothing to copy");
		db.exec("insert into user_prompts (id, session_id, content) values (3, 's3', 'новая задача')");
		assert.equal(syncPrompts(db, sidecar), 1);
		assert.equal(syncPrompts(db, sidecar), 0);
	});
});

test("stats counts observations, findings and prompts", () => {
	withStore({}, ({ db, sidecar, dir }) => {
		const s = stats(db, sidecar, resolvePaths({ ENGRAM_DATA_DIR: dir, MEMSEM_CACHE_DIR: join(dir, "cache") }));
		assert.equal(s.observations, 5);
		assert.equal(s.findings, 2);
		assert.equal(s.prompts, 2);
		assert.equal(s.promptsIndexed, 2);
	});
});

test("memory_session_summary sends the title the daemon demands", () => {
	const request = buildRequest(
		TOOLS.memory_session_summary,
		{ content: "what was done" },
		{ project: "p1", sessionId: "s1" },
	);
	const body = request.body as Record<string, unknown>;
	// POST /observations answers "observation title is required" without one, so every
	// call failed until the spec supplied a default.
	assert.equal(body.title, "Session summary");
	assert.equal(body.type, "session_summary");
	assert.equal(body.content, "what was done");
	assert.equal(body.session_id, "s1");
});

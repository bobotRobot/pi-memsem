/**
 * The extension's own surface: does it register the two tools, and does each
 * one answer on a real (synthetic) store?
 *
 * The harness is a plain object with the two methods the extension uses, so
 * this runs under `node --test` without Pi. It catches the failures that unit
 * tests of the ranker cannot: a typo in the tool schema, a wrong parameter
 * name, an unhandled missing store.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Tool = {
	name: string;
	label: string;
	description: string;
	parameters: Record<string, unknown>;
	execute: (
		id: string,
		params: Record<string, unknown>,
	) => Promise<{ content: { text: string }[]; details: Record<string, unknown> }>;
};

type Loaded = {
	tools: Map<string, Tool>;
	close: () => void;
	compact: () => void;
	sent: { content: unknown; options?: Record<string, unknown> }[];
};

function fixture(): { dir: string; store: string } {
	const dir = mkdtempSync(join(tmpdir(), "memsem-ext-"));
	const store = join(dir, "engram.db");
	const db = new DatabaseSync(store);
	db.exec(`
		create table observations (id integer primary key, session_id text not null,
			type text not null, title text, content text, project text, deleted_at text);
		create table user_prompts (id integer primary key, session_id text, content text);
		create virtual table observations_fts using fts5(title, content);
	`);
	db.exec(`
		insert into observations values
			(1,'s1','feature','Карта','Экран настроек карты', 'p1', null),
			(2,'s2','decision','Бэкап','Резервное копирование базы', 'p2', null),
			(3,'s1','session_summary','Session summary','Продолжили работу над картой', 'p1', null),
			(10,'s1','passive','Кольцо фокуса','Кнопкам добавлено кольцо фокуса', 'p1', null);
		insert into observations_fts (rowid, title, content) values
			(1,'Карта','Экран настроек карты'),
			(2,'Бэкап','Резервное копирование базы'),
			(3,'Session summary','Продолжили работу над картой'),
			(10,'Кольцо фокуса','Кнопкам добавлено кольцо фокуса');
		insert into user_prompts values (1,'s1','продолжим работу над картой');
	`);
	db.close();
	return { dir, store };
}

async function loadExtension(store: string, cache: string): Promise<Loaded> {
	process.env.ENGRAM_DATA_DIR = store.replace(/[\\/]engram\.db$/, "");
	process.env.MEMSEM_CACHE_DIR = cache;
	// Import after the env is set: the extension resolves paths at load time.
	const mod = await import("../extensions/memsem.ts");
	const tools = new Map<string, Tool>();
	const handlers = new Map<string, () => void>();
	const sent: { content: unknown; options?: Record<string, unknown> }[] = [];
	const fake = {
		registerTool: (t: Tool) => void tools.set(t.name, t),
		registerCommand: () => {},
		on: (name: string, fn: () => void) => void handlers.set(name, fn),
		sendMessage: (content: unknown, options?: Record<string, unknown>) => {
			sent.push({ content, options });
		},
	};
	(mod.default as (pi: unknown) => void)(fake);
	// An open SQLite handle keeps the temp directory alive on Windows, so the
	// tests close through the same hook the host uses.
	return {
		tools,
		close: () => handlers.get("session_end")?.(),
		compact: () => handlers.get("session_compact")?.(),
		sent,
	};
}

function cleanup(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	} catch {
		// Best effort: a transient Windows lock must not fail a passing test.
	}
}

test("registers memory_search and memory_stats with a valid schema", async () => {
	const { dir, store } = fixture();
	const loaded = await loadExtension(store, join(dir, "cache"));
	try {
		const names = [...loaded.tools.keys()].sort();
		// The two local tools answer from SQLite; the rest are the daemon client.
		assert.ok(names.includes("memory_search"));
		assert.ok(names.includes("memory_stats"));
		assert.ok(names.includes("memory_save"), "the write tools are registered too");
		assert.ok(names.length > 15, `expected the daemon client to register its tools, got ${names.length}`);
		assert.equal(new Set(names).size, names.length, "a duplicated tool name would shadow the first");
		for (const t of loaded.tools.values()) {
			assert.ok(t.label.length > 0, "a tool without a label renders badly");
			assert.ok(t.description.length > 40, "the description is what the model reads");
			assert.equal(t.parameters.type, "object");
		}
	} finally {
		loaded.close();
		cleanup(dir);
	}
});

test("memory_search answers with ranked ids and marks the link rows", async () => {
	const { dir, store } = fixture();
	const loaded = await loadExtension(store, join(dir, "cache"));
	try {
		const out = await loaded.tools.get("memory_search")!.execute("t1", {
			query: "продолжим работу над картой",
			limit: 5,
			// The fixture rows live in p1/p2 and the temp directory is not a project,
			// so this test asks for the whole store on purpose.
			all_projects: true,
		});
		const text = out.content[0].text;
		assert.match(text, /#\d+ \[fts\]/);
		assert.match(text, /\[link\]/, "the session's finding must reach the answer");
		const results = out.details.results as { id: number }[];
		assert.ok(results.some((r) => r.id === 10));
	} finally {
		loaded.close();
		cleanup(dir);
	}
});

test("memory_stats reports the store shape", async () => {
	const { dir, store } = fixture();
	const loaded = await loadExtension(store, join(dir, "cache"));
	try {
		const out = await loaded.tools.get("memory_stats")!.execute("t2", {});
		const text = out.content[0].text;
		assert.match(text, /observations: 4/);
		assert.match(text, /findings:\s+1/);
		assert.match(text, /prompts:\s+1 stored, 1 indexed/);
	} finally {
		loaded.close();
		cleanup(dir);
	}
});

test("a missing store explains itself instead of throwing", async () => {
	const dir = mkdtempSync(join(tmpdir(), "memsem-none-"));
	const loaded = await loadExtension(join(dir, "engram.db"), join(dir, "cache"));
	try {
		const out = await loaded.tools.get("memory_search")!.execute("t3", { query: "что угодно" });
		assert.match(out.content[0].text, /No Engram store/);
	} finally {
		loaded.close();
		cleanup(dir);
	}
});

test("memory_search scopes to a project unless all_projects is set", async () => {
	const { dir, store } = fixture();
	const loaded = await loadExtension(store, join(dir, "cache"));
	try {
		const tool = loaded.tools.get("memory_search")!;
		const scoped = await tool.execute("t4", { query: "бэкап базы", limit: 5, project: "p1", mode: "bm25" });
		assert.equal(
			(scoped.details.results as unknown[]).length,
			0,
			"the p2 row must not answer a search scoped to p1",
		);
		const everywhere = await tool.execute("t5", {
			query: "бэкап базы",
			limit: 5,
			mode: "bm25",
			all_projects: true,
		});
		assert.ok(
			(everywhere.details.results as { project: string }[]).some((r) => r.project === "p2"),
			"all_projects must reach the other project",
		);
	} finally {
		loaded.close();
		cleanup(dir);
	}
});

test("a compaction queues the hint for the next turn", async () => {
	const { dir, store } = fixture();
	const loaded = await loadExtension(store, join(dir, "cache"));
	try {
		loaded.compact();
		assert.equal(loaded.sent.length, 1, "compaction must deliver exactly one hint");
		const [message] = loaded.sent;
		// nextTurn, not steer: the point is to reach the next request without
		// starting a turn of its own right after compaction.
		assert.equal(message.options?.deliverAs, "nextTurn");
		const body = JSON.stringify(message.content);
		assert.match(body, /memory_search/);
		assert.match(body, /compacted/);
	} finally {
		loaded.close();
		cleanup(dir);
	}
});

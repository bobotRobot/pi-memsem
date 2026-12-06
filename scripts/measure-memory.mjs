#!/usr/bin/env node
/**
 * Measure how a memory_search call is followed up, in real Pi session logs.
 *
 * Why this exists: the protocol was rewritten to name two call points instead of
 * asking for frequency. That claim is testable — a search placed well ends the
 * question, and a search placed late arrives after the files were already read.
 * This script is the test. It reads `~/.pi/agent/sessions/*` and reports, for every
 * memory_search tool result, what the assistant did next.
 *
 * Deliberately reads session logs rather than the search log: search-log.jsonl knows
 * what was returned, but only the session transcript knows whether it was used.
 *
 * Usage:
 *   node scripts/measure-memory.mjs [--since YYYY-MM-DD] [--project keeper]
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const sinceAt = args.indexOf("--since");
const since = sinceAt >= 0 ? args[sinceAt + 1] : undefined;
const projectAt = args.indexOf("--project");
const projectFilter = projectAt >= 0 ? args[projectAt + 1] : undefined;

const SESSIONS = join(homedir(), ".pi", "agent", "sessions");
const MEMORY_TOOLS = new Set(["memory_search", "memory_search_prompts", "memory_context"]);

function readMessages(file) {
	const messages = [];
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line.trim()) continue;
		let entry;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (entry.type === "message" && entry.message) messages.push(entry.message);
	}
	return messages;
}

/** What the assistant did in its first action after the search result. */
function nextAction(messages, from) {
	for (const message of messages.slice(from + 1, from + 4)) {
		if (message.role !== "assistant") continue;
		for (const block of message.content ?? []) {
			if (block?.type === "toolCall" && block.name) return block.name;
			if (block?.type === "text" && String(block.text ?? "").trim()) return "answer";
		}
	}
	return "unknown";
}

const rows = [];
for (const dir of readdirSync(SESSIONS)) {
	const full = join(SESSIONS, dir);
	let files;
	try {
		if (!statSync(full).isDirectory()) continue;
		files = readdirSync(full).filter((f) => f.endsWith(".jsonl"));
	} catch {
		continue;
	}
	if (projectFilter && !dir.toLowerCase().includes(projectFilter.toLowerCase())) continue;

	for (const name of files) {
		const path = join(full, name);
		let messages;
		try {
			if (since && statSync(path).mtime.toISOString().slice(0, 10) < since) continue;
			messages = readMessages(path);
		} catch {
			continue;
		}
		for (let i = 0; i < messages.length; i++) {
			const message = messages[i];
			if (message.role !== "toolResult" || !MEMORY_TOOLS.has(message.toolName)) continue;
			const text = (message.content ?? [])
				.map((c) => (typeof c === "object" ? String(c.text ?? "") : ""))
				.join(" ");
			const ids = (text.match(/#\d+/g) ?? []).length;
			rows.push({
				chars: text.length,
				ids,
				next: nextAction(messages, i),
				project: dir.replace(/^-+|-+$/g, ""),
			});
		}
	}
}

if (rows.length === 0) {
	console.log("no memory_search results found; run a session that searches memory first");
	process.exit(0);
}

const answer = rows.filter((r) => r.next === "answer").length;
const read = rows.filter((r) => r.next === "memory_get").length;
const save = rows.filter((r) => r.next === "memory_save" || r.next === "memory_update").length;
const empty = rows.filter((r) => r.ids === 0).length;
const sizes = rows.map((r) => r.chars).sort((a, b) => a - b);

console.log(`searches measured: ${rows.length}`);
console.log(`  closed the question (answered next): ${answer} (${Math.round((100 * answer) / rows.length)}%)`);
console.log(`  read a candidate in full:            ${read}`);
console.log(`  wrote back:                          ${save}`);
console.log(`  returned nothing:                    ${empty} (${Math.round((100 * empty) / rows.length)}%)`);
console.log(`  answer size: median ${sizes[Math.floor(sizes.length / 2)]}, mean ${Math.round(sizes.reduce((a, b) => a + b, 0) / sizes.length)}, max ${sizes[sizes.length - 1]} chars`);

const byNext = new Map();
for (const row of rows) byNext.set(row.next, (byNext.get(row.next) ?? 0) + 1);
console.log("\nnext action after the search:");
for (const [name, count] of [...byNext].sort((a, b) => b[1] - a[1])) {
	console.log(`  ${String(count).padStart(4)}  ${name}`);
}

#!/usr/bin/env node
/**
 * Split the memory_search measurement at a cutoff, using the timestamps inside the
 * session entries rather than file mtimes.
 *
 * Why: the "before" and "after" of a protocol change cannot be told apart by mtime —
 * a session file keeps being written after the change, so its old searches would land
 * in the "after" bucket. Each entry carries its own ISO timestamp; that is the honest
 * boundary.
 *
 * Usage:
 *   node scripts/measure-memory.mjs --split 2026-12-06T17:35:00Z
 */

import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const argv = process.argv.slice(2);
const splitAt = argv.indexOf("--split");
const cutoff = splitAt >= 0 ? Date.parse(argv[splitAt + 1]) : null;

const SESSIONS = join(homedir(), ".pi", "agent", "sessions");
const MEMORY_TOOLS = new Set(["memory_search", "memory_search_prompts", "memory_context"]);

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
	let files;
	try {
		files = readdirSync(join(SESSIONS, dir)).filter((f) => f.endsWith(".jsonl"));
	} catch {
		continue;
	}
	for (const name of files) {
		let lines;
		try {
			lines = readFileSync(join(SESSIONS, dir, name), "utf8").split("\n");
		} catch {
			continue;
		}
		const messages = [];
		for (const line of lines) {
			if (!line.trim()) continue;
			let entry;
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			if (entry.type === "message" && entry.message) messages.push({ ...entry.message, at: entry.timestamp });
		}
		for (let i = 0; i < messages.length; i++) {
			const message = messages[i];
			if (message.role !== "toolResult" || !MEMORY_TOOLS.has(message.toolName)) continue;
			const text = (message.content ?? [])
				.map((c) => (typeof c === "object" ? String(c.text ?? "") : ""))
				.join(" ");
			rows.push({
				at: message.at ?? "",
				time: Date.parse(message.at ?? ""),
				chars: text.length,
				ids: (text.match(/#\d+/g) ?? []).length,
				next: nextAction(messages, i),
				project: dir.replace(/^-+|-+$/g, "").replace(/--/g, " "),
			});
		}
	}
}

function report(label, subset) {
	if (subset.length === 0) {
		console.log(`${label}: no searches`);
		return;
	}
	const answered = subset.filter((r) => r.next === "answer").length;
	const empty = subset.filter((r) => r.ids === 0).length;
	const sizes = subset.map((r) => r.chars).sort((a, b) => a - b);
	const pct = (n) => Math.round((100 * n) / subset.length);
	console.log(`${label}: ${subset.length} searches`);
	console.log(`   answered straight away: ${answered} (${pct(answered)}%)`);
	console.log(`   returned nothing:       ${empty} (${pct(empty)}%)`);
	console.log(`   median answer:          ${sizes[Math.floor(sizes.length / 2)]} chars`);
	const byNext = new Map();
	for (const row of subset) byNext.set(row.next, (byNext.get(row.next) ?? 0) + 1);
	console.log(`   next: ${[...byNext].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}×${v}`).join(", ")}`);
}

rows.sort((a, b) => a.time - b.time);

if (cutoff) {
	report(`BEFORE ${new Date(cutoff).toISOString()}`, rows.filter((r) => r.time < cutoff));
	console.log();
	report(`AFTER  ${new Date(cutoff).toISOString()}`, rows.filter((r) => r.time >= cutoff));
	console.log("\nlast 8 searches:");
	for (const row of rows.slice(-8)) {
		console.log(`  ${row.at.slice(0, 19)}  ${row.next.padEnd(14)} ids=${row.ids} ${row.chars}c  ${row.project.slice(0, 26)}`);
	}
} else {
	report("ALL", rows);
}

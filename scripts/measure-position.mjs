#!/usr/bin/env node
/**
 * Where in the current *task* a memory_search lands, not where in the session.
 *
 * Two earlier attempts at this number were wrong in a way worth recording, because
 * each produced a confident-looking percentage that meant nothing:
 *
 *   1. "did the model answer immediately after the search" — the protocol tells it to
 *      read the candidate with memory_get first, so obeying the instruction lowered the
 *      score while the search was being used better.
 *   2. "how many tool calls preceded the search in the session" — in a resumed session
 *      that count is the length of the session, not the lateness of the search: a
 *      search on step 400 of a long file can be the first thing done for a request.
 *
 * The anchor that survives both objections is the last user message. The protocol says
 * to search before investigating an area, and "an area" is scoped by the request being
 * served, not by the lifetime of the file.
 *
 * Reported per search:
 *   sincePrompt - investigation calls (read/bash/grep/execute) since the last user turn
 *   outcome     - how the chain ended within 12 messages
 *
 * Usage: node scripts/measure-position.mjs [--split 2026-12-06T17:35:00Z]
 */

import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const argv = process.argv.slice(2);
const splitAt = argv.indexOf("--split");
const cutoff = splitAt >= 0 ? Date.parse(argv[splitAt + 1]) : null;

const SESSIONS = join(homedir(), ".pi", "agent", "sessions");
const INVESTIGATE = new Set(["read", "bash", "grep", "ctx_execute", "ctx_batch", "symbol_search", "module_report"]);
const SEARCH = new Set(["memory_search", "memory_search_prompts", "memory_context"]);
const MEMORY_READ = new Set(["memory_get", "memory_context"]);

function outcome(messages, from) {
	let readMemory = false;
	for (const message of messages.slice(from + 1, from + 13)) {
		if (message.role === "toolResult" && MEMORY_READ.has(message.toolName)) readMemory = true;
		if (message.role === "user") return "task moved on";
		if (message.role !== "assistant") continue;
		for (const block of message.content ?? []) {
			if (block?.type === "toolCall" && SEARCH.has(block.name)) return "searched again";
			if (block?.type === "text" && String(block.text ?? "").trim()) {
				return readMemory ? "answer after read" : "answer directly";
			}
		}
	}
	return "no answer in 12 messages";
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
			try {
				const entry = JSON.parse(line);
				if (entry.type === "message" && entry.message) messages.push({ ...entry.message, at: entry.timestamp });
			} catch {
				// A truncated final line is normal in a live session.
			}
		}
		let sincePrompt = 0;
		for (let i = 0; i < messages.length; i++) {
			const message = messages[i];
			if (message.role === "user") sincePrompt = 0;
			if (message.role === "assistant") {
				for (const block of message.content ?? []) {
					if (block?.type === "toolCall" && INVESTIGATE.has(block.name)) sincePrompt++;
				}
			}
			if (message.role !== "toolResult" || !SEARCH.has(message.toolName)) continue;
			rows.push({
				at: (message.at ?? "").slice(0, 19),
				time: Date.parse(message.at ?? ""),
				sincePrompt,
				outcome: outcome(messages, i),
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
	const pct = (n) => Math.round((100 * n) / subset.length);
	const early = subset.filter((r) => r.sincePrompt <= 2).length;
	const veryLate = subset.filter((r) => r.sincePrompt >= 10).length;
	const used = subset.filter((r) => r.outcome.startsWith("answer")).length;
	const again = subset.filter((r) => r.outcome === "searched again").length;
	const silent = subset.filter((r) => r.outcome === "no answer in 12 messages").length;
	const median = [...subset.map((r) => r.sincePrompt)].sort((a, b) => a - b)[Math.floor(subset.length / 2)];
	console.log(`${label}: ${subset.length} searches`);
	console.log(`   within 2 calls of the request: ${early} (${pct(early)}%)`);
	console.log(`   10+ calls into the request:    ${veryLate} (${pct(veryLate)}%)`);
	console.log(`   median calls since the prompt: ${median}`);
	console.log(`   used in an answer:             ${used} (${pct(used)}%)`);
	console.log(`   searched again instead:        ${again} (${pct(again)}%)`);
	console.log(`   no answer within 12 messages:  ${silent} (${pct(silent)}%)`);
}

rows.sort((a, b) => a.time - b.time);
if (cutoff) {
	report("BEFORE", rows.filter((r) => r.time < cutoff));
	console.log();
	report("AFTER ", rows.filter((r) => r.time >= cutoff));
} else {
	report("ALL", rows);
}

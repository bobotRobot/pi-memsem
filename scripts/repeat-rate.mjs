/**
 * Report the share of failures that are a repeat of a call that already failed.
 *
 * Why not the guard-block rate: measured on 2026-12-12, commits from a
 * `paseo/worktrees` checkout were blocked 7.5% of the time and commits from the main
 * repository 33.7%, so that metric moves when the working directory moves and cannot
 * attribute anything to memory. This one counts a failure the agent retried, which is
 * wrong wherever it is done.
 *
 * Run: node --experimental-strip-types scripts/repeat-rate.mjs [--project keeper]
 *
 * Read-only. Writes nothing.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { MARK, sideOf } from "../src/baseline.ts";
import { isKnown, median, repeatShare, repeatsOf, shareBySession, signatureOf } from "../src/repeats.ts";
import { openSidecarFor, openStore, resolvePaths, search } from "../src/core.ts";

const args = process.argv.slice(2);
const projectArg = args.indexOf("--project");
const projectFilter = projectArg >= 0 ? args[projectArg + 1] : null;

const SESSIONS = join(homedir(), ".pi", "agent", "sessions");

/** Session directories are named after their cwd; the filter is a substring match. */
function sessionRows() {
	const rows = [];
	for (const dir of readdirSync(SESSIONS)) {
		if (projectFilter !== null && !dir.toLowerCase().includes(projectFilter.toLowerCase())) continue;
		const full = join(SESSIONS, dir);
		// The sessions directory holds stray files, and readdirSync on them throws ENOTDIR.
		if (!statSync(full).isDirectory()) continue;
		for (const file of readdirSync(full)) {
			if (file.endsWith(".jsonl")) rows.push({ dir, file });
		}
	}
	return rows;
}

const failures = [];
const perSide = {
	before: { results: 0, errors: 0 },
	after: { results: 0, errors: 0 },
	unknown: { results: 0, errors: 0 },
};

for (const { dir, file } of sessionRows()) {
	const session = file.replace(/\.jsonl$/, "");
	const pending = new Map();
	for (const line of readFileSync(join(SESSIONS, dir, file), "utf8").split("\n")) {
		if (!line.trim()) continue;
		let entry;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (entry.type !== "message") continue;
		const message = entry.message ?? {};
		const at = typeof entry.timestamp === "string" ? entry.timestamp : "";
		if (message.role === "assistant") {
			for (const block of message.content ?? []) {
				if (block?.type !== "toolCall") continue;
				pending.set(String(block.id ?? ""), JSON.stringify(block.arguments ?? {}));
			}
			continue;
		}
		if (message.role !== "toolResult") continue;
		const side = sideOf(at);
		perSide[side].results += 1;
		if (message.isError !== true) continue;
		perSide[side].errors += 1;
		const text = (message.content ?? [])
			.map((part) => (typeof part?.text === "string" ? part.text : ""))
			.join(" ")
			.trim();
		failures.push({
			signature: signatureOf(String(message.toolName ?? "?"), text),
			call: pending.get(String(message.toolCallId ?? "")) ?? "",
			toolName: String(message.toolName ?? "?"),
			at,
			session,
		});
	}
}

const rows = repeatsOf(failures);
const share = repeatShare(rows);
const pct = (n, d) => (d === 0 ? "—" : `${((100 * n) / d).toFixed(1)}%`);

console.log(`mark: ${MARK} (pi-memsem 0.6.0, recall hook on tool_call)`);
console.log(`scope: ${projectFilter ?? "all projects"}`);
console.log();
console.log("bucket    tool results   errors   error rate");
for (const side of ["before", "after", "unknown"]) {
	const b = perSide[side];
	console.log(
		`${side.padEnd(9)} ${String(b.results).padStart(13)} ${String(b.errors).padStart(8)} ${pct(b.errors, b.results).padStart(12)}`,
	);
}
console.log();
const sessions = shareBySession(failures);
const medianShare = median(sessions.map((s) => s.share));

// The before/after split is the one comparison the mark exists for, so it gets the
// same median-per-session treatment: pooling would let one September session decide
// whether the hook works, which is precisely the error the guard-block rate made.
for (const side of ["before", "after"]) {
	const list = failures.filter((f) => sideOf(f.at) === side);
	if (list.length === 0) continue;
	const per = shareBySession(list);
	console.log(
		`${side.padEnd(6)}: ${String(list.length).padStart(5)} failures in ${String(per.length).padStart(3)} sessions` +
			`  median session ${(100 * median(per.map((s) => s.share))).toFixed(1)}%` +
			`  pooled ${(100 * repeatShare(repeatsOf(list))).toFixed(1)}%`,
	);
}
console.log();
console.log(`failures: ${failures.length} across ${rows.length} distinct signatures`);
console.log(`sessions with failures: ${sessions.length}`);
console.log();
console.log(`repeated, median session: ${(100 * medianShare).toFixed(1)}%`);
console.log(`repeated, pooled         : ${(100 * share).toFixed(1)}% — one runaway session can carry this`);
const worst = sessions[0];
if (worst !== undefined) {
	console.log(
		`  heaviest session ${worst.session}: ${worst.count} failures (${((100 * worst.count) / failures.length).toFixed(0)}% of all), ${(100 * worst.share).toFixed(1)}% repeated`,
	);
}
console.log();
console.log("worst signatures (count / how many were retries):");
for (const row of rows.slice(0, 8)) {
	const name = row.signature.length > 96 ? `${row.signature.slice(0, 96)}…` : row.signature;
	console.log(`  ${String(row.count).padStart(4)} / ${String(row.repeated).padStart(4)}  ${name}`);
}

// Does the store already know about the mistake that repeated? The recall hook injects
// only `pattern` and `discovery` rows, so those are what counts as "known": a repeat the
// store could have offered is a memory miss, while a repeat nobody wrote down is just a
// new bug. Searching with the signature as a query returns plenty of noise (a row about
// a UI button matched "file modified since read"), so a hit counts only when the row
// covers half the signature's words — `isKnown` and `KNOWN_COVERAGE` in src/repeats.ts.
const repeated = rows.filter((r) => r.repeated > 0);
const paths = resolvePaths();
const store = openStore(paths.store);
const sidecar = openSidecarFor(paths.cache);

/** Which repeated signatures the store already holds a `pattern`/`discovery` row for. */
function knownSplit(list) {
	const known = [];
	const unknown = [];
	for (const row of list) {
		const query = row.signature.replace(/^[a-z_]+:\s*/, "").slice(0, 120);
		const found = search(store, sidecar, query, 5, "link", projectFilter ?? undefined);
		const patterns = found.results
			.filter((r) => r.type === "pattern" || r.type === "discovery")
			.map((r) => ({ text: `${r.title} ${r.snippet}` }));
		if (isKnown(row.signature, patterns)) known.push(row);
		else unknown.push(row);
	}
	return { known, unknown };
}

if (store !== null && repeated.length > 0) {
	const all = knownSplit(repeated);
	const k = all.known.reduce((s, r) => s + r.repeated, 0);
	const u = all.unknown.reduce((s, r) => s + r.repeated, 0);
	console.log();
	console.log("repeats the store knew about (pattern/discovery the hook could inject):");
	console.log(`  known   : ${String(all.known.length).padStart(3)} signatures, ${String(k).padStart(4)} repeats (${pct(k, k + u)})`);
	console.log(`  unknown : ${String(all.unknown.length).padStart(3)} signatures, ${String(u).padStart(4)} repeats (${pct(u, k + u)})`);

	// The question the whole exercise asks: a repeat the store could have offered and
	// did not. Splitting it by the mark is the difference between "memory missed it
	// before the hook existed" (expected) and "memory missed it while the hook was
	// live" (the failure worth fixing). Measured 2026-12-15: before the mark 127 known
	// repeats (the git-main block), after the mark 0.
	for (const side of ["before", "after"]) {
		const list = failures.filter((f) => sideOf(f.at) === side);
		if (list.length === 0) continue;
		const split = knownSplit(repeatsOf(list).filter((r) => r.repeated > 0));
		const ks = split.known.reduce((s, r) => s + r.repeated, 0);
		const us = split.unknown.reduce((s, r) => s + r.repeated, 0);
		console.log(
			`  ${side.padEnd(6)}: ${String(ks).padStart(4)} repeats the store knew, ${String(us).padStart(4)} it did not`,
		);
		for (const row of split.known.slice(0, 4)) {
			console.log(`    ${String(row.repeated).padStart(4)} known repeats  ${row.signature.slice(0, 80)}`);
		}
	}
}
console.log();
console.log("Read this as: the share of mistakes the agent walked into twice. It does not move");
console.log("with the working directory, which the guard-block rate did. A drop is evidence that");
console.log("something taught it; only the store can say whether that something was memory.");

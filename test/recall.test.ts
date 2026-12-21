/**
 * Tests for recall-at-the-moment-of-action.
 *
 * The numbers these decisions came from are in src/recall.ts's header: a
 * memory_search before a `git commit` in 1 of 1630 calls, zero searches after
 * 370 guard blocks, and a recorded trap that fired 296 times while sitting at
 * position 1 for a properly worded query. The store was fine; nobody asked.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { actionFor, keepTrap, trapMessage } from "../src/recall.ts";

test("actions with recorded traps are recognised", () => {
	assert.equal(actionFor("cd /d/projects/keeper && git commit -m x")?.label, "git commit/merge");
	assert.equal(actionFor("git push origin feat/x")?.label, "git push");
	assert.equal(actionFor('psql -c "select 1"')?.label, "psql");
	assert.equal(actionFor("npm install lodash")?.label, "install");
	assert.equal(actionFor("python -m pytest -q")?.label, "tests");
});

test("commands without a recorded trap cost no lookup", () => {
	// A false positive is not free: it spends a search plus a message the model
	// must read, which is the attention this feature exists to save.
	for (const command of ["ls -la", "git status", "cat file.txt", "echo hi", "npm test", ""]) {
		assert.equal(actionFor(command), null, `${command} should not trigger a lookup`);
	}
	// A hyphen is a word boundary, so a plain `merge` alternative matched every
	// read-only `git merge-base` call: 31 of 230 keeper hints in one week.
	assert.equal(actionFor("git merge-base --is-ancestor a b"), null, "merge-base is not a commit");
	assert.equal(actionFor("git merge-base HEAD main"), null, "merge-base is not a commit");
	assert.equal(actionFor("git merge --no-ff feat/ui")?.label, "git commit/merge", "a real merge still triggers");
});

test("only rule and cause rows are injected", () => {
	const rows = [
		{ id: 171, type: "pattern", title: "Git: commits to main are blocked" },
		{ id: 490, type: "decision", title: "Parallel UI session" },
		{ id: 1622, type: "passive", title: "Over to you" },
		{ id: 601, type: "discovery", title: "Hole in the git guard" },
		{ id: 999, type: "pattern", title: "   " },
	];
	const kept = keepTrap(rows);
	assert.deepEqual(
		kept.map((row) => row.id),
		[171, 601],
		"a decision, a passive row or a blank title must not be injected",
	);
});

test("at most three rows, so the hint stays one glance", () => {
	const rows = Array.from({ length: 9 }, (_, i) => ({
		id: i + 1,
		type: "pattern",
		title: `rule ${i + 1}`,
	}));
	assert.equal(keepTrap(rows).length, 3);
});

test("nothing to say produces no message", () => {
	const action = { label: "git commit/merge", query: "q" };
	assert.equal(trapMessage(action, []), null);
});

test("the message names the action and points at memory_get", () => {
	const action = { label: "git commit/merge", query: "q" };
	const message = trapMessage(action, [
		{ id: 171, type: "pattern", title: "Commits to main are blocked" },
	]);
	assert.ok(message);
	assert.match(message, /git commit\/merge/u);
	assert.match(message, /#171 \[pattern\]/u);
	// The row may not apply; the model is reminded, not ordered.
	assert.match(message, /ignore it/u);
	assert.match(message, /memory_get/u);
});

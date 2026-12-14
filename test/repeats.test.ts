import { test } from "node:test";
import assert from "node:assert/strict";

import { coverageOf, isKnown, repeatShare, repeatsOf, signatureOf, signatureWords } from "../src/repeats.ts";

test("a signature ignores paths and numbers, so one mistake stays one signature", () => {
	// The guard-block metric's failure was comparing things that were not alike; a
	// signature that keeps the path or the line number repeats that error one level
	// down, producing thousands of "distinct" signatures that are one rake.
	const a = signatureOf("bash", "Error: no such file D:/projects/keeper/src/a.ts line 42");
	const b = signatureOf("bash", "Error: no such file D:/projects/keeper/src/b.ts line 77");
	assert.equal(a, b);
	assert.ok(a.includes("<path>"));
	assert.ok(a.includes("<n>"));
});

test("a signature keeps enough to tell one family from another", () => {
	const commit = signatureOf("bash", "BLOCKED: Direct commits to 'main' are forbidden.");
	const push = signatureOf("bash", "BLOCKED: Direct push to protected branch.");
	assert.notEqual(commit, push);
});

test("failing the same way again in one session is a repeat, whatever the command", () => {
	// The definition that matters: an agent that fails rarely repeats the byte-identical
	// command — it changes the path, drops a flag, adds a redirect. Counting only exact
	// retries gave a median session of 0.0% across 259 keeper sessions, which measures
	// nothing. Same normalized signature inside one session is the behaviour.
	const failures = [
		{ signature: "bash: no such file", call: "ls /nope", toolName: "bash", at: "1", session: "s1" },
		{ signature: "bash: no such file", call: "ls /nope/other", toolName: "bash", at: "2", session: "s1" },
		{ signature: "bash: no such file", call: "cat /nope", toolName: "bash", at: "3", session: "s1" },
	];
	const rows = repeatsOf(failures);
	assert.equal(rows[0].count, 3);
	const repeatRow = rows.find((r) => r.signature === "bash: no such file");
	assert.ok(repeatRow !== undefined);
	// The first failure is new, the second and third are the same rake again.
	assert.equal(repeatRow.repeated, 2);
	assert.equal(repeatsOf([failures[0]]).find((r) => r.signature === "bash: no such file")?.repeated, 0);
});

test("the same call in another session is not a repeat", () => {
	// Two sessions independently hitting the same mistake is a different signal from one
	// session failing, retrying and failing again: only the latter means the agent did not
	// learn from what it already saw.
	const failures = [
		{ signature: "bash: no such file", call: "ls /nope", toolName: "bash", at: "1", session: "s1" },
		{ signature: "bash: no such file", call: "ls /nope", toolName: "bash", at: "2", session: "s2" },
	];
	assert.equal(repeatsOf(failures)[0].repeated, 0);
});

test("the share is over failures, not over signatures", () => {
	const rows = [
		{ signature: "a", count: 8, repeated: 2 },
		{ signature: "b", count: 2, repeated: 2 },
	];
	assert.equal(repeatShare(rows), 0.4);
	assert.equal(repeatShare([]), 0);
});

test("a real hit covers most of the signature's words, noise covers almost none", () => {
	// Measured against the live store on 2026-12-15: #171 (the git-main trap) covers 8 of
	// the 9 words of that failure, while the best "match" for `edit: retryable — file
	// modified since read` was a row about a UI button at 0/8. Half the words is the line;
	// below it a single shared token (“read”, “got”) makes any row a match.
	const commit = signatureWords("bash: blocked: direct commits to 'main' are forbidden");
	assert.ok(isKnown("bash: blocked: direct commits to 'main' are forbidden", [
		{ text: "#171 [pattern] Git: коммиты в main блокируются — только feature branch blocked direct commits main forbidden" },
	]));
	assert.ok(!isKnown("edit: retryable — file modified since read", [
		{ text: "Кнопка «вниз, к свежему» не гасла никогда — две причины, обе от замера" },
	]));
	assert.ok(coverageOf(commit, "main blocked direct commits") > 0.5);
});

test("grammar words do not make a match", () => {
	// Without the noise list, "expected array, got string" matched any row containing
	// "for" or "was" — English grammar puts them in every sentence, so they cannot
	// identify anything. Single shared content words ("got") are handled by the
	// coverage threshold instead, not by discarding them here.
	const words = signatureWords("read: validation failed for tool: expected array was got string");
	assert.ok(!words.includes("for"));
	assert.ok(!words.includes("was"));
	assert.ok(words.includes("validation"));
	assert.ok(words.includes("array"));
});

test("an empty or unrelated candidate set is not known", () => {
	assert.equal(isKnown("bash: blocked: direct commits to 'main'", []), false);
	assert.equal(isKnown("", [{ text: "anything" }]), false);
});

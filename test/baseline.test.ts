/**
 * Tests for the measurement baseline.
 *
 * The cutoff decides which side of the 0.6.0 release a call lands on, so getting
 * it wrong silently rewrites every number in the report. It lives in code rather
 * than on a command line for exactly this reason.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { BASELINE, MARK, sideOf } from "../src/baseline.ts";

test("the mark is a fixed instant, not a floating date", () => {
	assert.equal(MARK, "2026-12-09T17:27:03");
	// Not midnight: the hook only became live when b6f4989 landed at 20:27 MSK, and
	// counting the seven hours before it as "after" inflates the sample that decides
	// whether the hook works. This assertion is the regression guard for that error.
	assert.ok(!Number.isNaN(Date.parse(MARK)));
});

test("calls are split on the correct side of the mark", () => {
	assert.equal(sideOf("2026-12-08T23:59:59"), "before");
	// The hook's own commit sits exactly on the mark and belongs to the after side.
	assert.equal(sideOf("2026-12-09T17:27:03"), "after");
	// A commit made earlier the same day, before the hook existed, is still "before".
	assert.equal(sideOf("2026-12-09T11:38:00"), "before");
	assert.equal(sideOf("2026-12-10T08:00:00"), "after");
});

test("a timestamp that cannot be read is not counted on either side", () => {
	// An unparseable or missing timestamp must not fall into a bucket: it would
	// otherwise land in whichever side sorts last and bias the comparison.
	for (const value of [undefined, null, "", "not-a-date", "2026"]) {
		assert.equal(sideOf(value), "unknown", `${String(value)} should be unknown`);
	}
});

test("the baseline is the git-commit rate, and the report compares like with like", () => {
	// The trap this guards against actually happened: the report first compared an
	// all-actions block rate (14%) against a git-commit baseline (23%) and called
	// it a win. The figures must stay distinguishable.
	assert.equal(BASELINE.commits, 1630);
	assert.equal(BASELINE.commitsBlocked, 370);
	assert.equal(BASELINE.blockRatePct, 23);
	assert.equal(Math.round((100 * BASELINE.commitsBlocked) / BASELINE.commits), BASELINE.blockRatePct);
});

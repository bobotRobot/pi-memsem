/**
 * Recall memory at the moment of action, without asking the model to decide.
 *
 * Measured on this host before this file existed (731 session files):
 *
 * - 1630 `git commit` calls, and a `memory_search` in the preceding ten calls in
 *   **1** of them (0.1%);
 * - 370 of those commits were blocked by a guard, and the model went to memory
 *   after a block **0** times;
 * - the trap "commits to main are blocked" was recorded on 2026-09-13 (#171) and
 *   fired **296** times afterwards;
 * - asked properly, search returns that record at position 1 — so the store and
 *   the ranker work, and the protocol simply is not consulted at the moment it
 *   matters.
 *
 * So the protocol's advice ("search before you investigate") cannot fix this: by
 * the time the model is choosing a tool call, the decision is already made. This
 * module supplies the missing link from the other side: when an action the memory
 * has a warning about is about to run, the warning is put in front of the model as
 * a message, not as something the model must choose to fetch.
 *
 * Two rules keep it from becoming noise:
 *
 * 1. Only actions with a known trap shape are looked up (git commit, git push,
 *    database clients, package installs). A lookup on every tool call would spend
 *    the attention it is trying to save.
 * 2. Only rows of type `pattern` or `discovery` are reported — the two types that
 *    hold hard-won rules and non-obvious causes. A `decision` is project history
 *    and a `passive` row is a paraphrase of the dialogue, so counting records were
 *    reproduced in that field in many earlier observations this session.
 */

/** An action worth checking memory for, with the words that find its traps. */
export interface ActionHint {
	/** Human name used in the injected line. */
	label: string;
	/** Search query. Worded as the model would ask, not as the command reads. */
	query: string;
}

const ACTION_PATTERNS: Array<{ test: RegExp; hint: ActionHint }> = [
	{
		// `merge(?!-base)`: a hyphen is a word boundary, so plain `merge` also fired on
		// every read-only `git merge-base` run (31 of 230 keeper hints since the mark).
		test: /\bgit\s+(?:commit|merge(?!-base)|rebase)\b/,
		hint: { label: "git commit/merge", query: "git commit main blocked feature branch rule" },
	},
	{
		test: /\bgit\s+(?:push|push\s+-u)\b/,
		hint: { label: "git push", query: "git push protected branch blocked rule" },
	},
	{
		test: /\b(?:psql|pg_dump|pg_restore)\b/,
		hint: { label: "psql", query: "psql prod database connection docker" },
	},
	{
		test: /\b(?:pip|poetry|uv|npm|pnpm|yarn)\s+(?:install|add|i)\b/,
		hint: { label: "install", query: "install dependency resolved versions lock" },
	},
	{
		test: /\b(?:pytest|jest|vitest)\b|python\s+-m\s+pytest/,
		hint: { label: "tests", query: "tests conftest import fail environment" },
	},
];

/**
 * The action a command represents, or null when the command is not one the
 * memory holds traps for.
 *
 * Deliberately conservative: a false positive costs a wasted lookup and a
 * message the model must read, so only actions measured to have repeat traps are
 * listed. The command is matched as a whole string, not argv-parsed — the corpus
 * runs these through `cd … && git …` chains and shell wrappers.
 */
export function actionFor(command: string): ActionHint | null {
	if (typeof command !== "string" || command.length === 0) return null;
	for (const { test, hint } of ACTION_PATTERNS) {
		if (test.test(command)) return hint;
	}
	return null;
}

/** A row worth putting in front of the model. */
export interface TrapRow {
	id: number;
	type: string;
	title: string;
}

const WARN_TYPES = new Set(["pattern", "discovery"]);

/**
 * Keep only rows that carry a hard-won rule or a non-obvious cause.
 *
 * Exported because the filtering decision is the interesting part and it should
 * be testable without a store: `decision` rows are project history, `passive`
 * rows restate the dialogue, and `progress`/`summary` describe a past state.
 */
export function keepTrap(rows: Array<{ id: number; type: string; title: string }>): TrapRow[] {
	return rows
		.filter((row) => WARN_TYPES.has(row.type))
		.filter((row) => typeof row.title === "string" && row.title.trim().length > 0)
		.slice(0, 3)
		.map((row) => ({ id: row.id, type: row.type, title: row.title.trim() }));
}

/**
 * The message to inject, or null when there is nothing worth saying.
 *
 * Worded as a reminder rather than a command: the model is mid-task and the row
 * may be irrelevant, so it is told what is known and left to judge. One line
 * each, because this lands in the context of every flagged action.
 */
export function trapMessage(action: ActionHint, rows: TrapRow[]): string | null {
	if (rows.length === 0) return null;
	const lines = rows.map((row) => `- #${row.id} [${row.type}] ${row.title}`);
	return [
		`Memory on this action (${action.label}); from earlier sessions:`,
		...lines,
		`Use it if it applies, or ignore it and say why. Read one with memory_get.`,
	].join("\n");
}

/**
 * How often the agent steps on a rake it has already stepped on.
 *
 * Why this replaces the guard-block rate. The old metric — the share of watched
 * actions that end `BLOCKED` — was chosen as the one number that decides whether
 * pre-action recall works, and it turned out to measure the environment instead.
 * Measured on 2026-12-12 over keeper's transcripts, only 7.5% of commits launched
 * from a `paseo/worktrees` checkout were ever blocked, against 33.7% from the main
 * repository, so a day spent in worktrees reads as "the hook works" and a day spent
 * on main reads as "the hook does nothing" regardless of what the hook does. The
 * post-mark sample was 41 worktree commits and one main-repo commit: 0 blocked,
 * which a hook that did nothing would produce with ~4% probability. That is not a
 * win, it is a change of address, and the honest move is a metric the address
 * cannot move.
 *
 * This one counts behaviour that is wrong wherever it happens: a tool call fails,
 * the agent eventually makes the same call again in the same session, and it fails
 * again. A signature is "the same mistake", not "the same error text" — the text is
 * normalised so paths, line numbers and durations do not split one rake into fifty.
 *
 * The comparison that matters is then not before/after a deploy but *would memory
 * have helped*: repeated signatures that a `pattern` or `discovery` row already
 * describes, and whether that row sits where a lookup would surface it. A repeat
 * the store already knows about, happening again, is the failure this package exists
 * to prevent.
 */

/** How many trailing characters of a failure message identify its family. */
const HEAD = 120;
/** A repeat counts only when the identical call is retried within this many tool calls. */
export const RETRY_WINDOW = 12;

export interface Failure {
	/** Normalised signature: tool name plus a cleaned message head. */
	signature: string;
	/** The call itself, verbatim, so a retry can be recognised. */
	call: string;
	toolName: string;
	/** Session + timestamp, so a report can say when. */
	at: string;
	session: string;
}

export interface Repeat {
	signature: string;
	count: number;
	/** Failures that were followed by the same call failing again. */
	repeated: number;
}

/**
 * Collapse a failure message to the part that identifies its family.
 *
 * Paths, numbers and quoted values differ between two instances of one mistake, and
 * leaving them in turns every occurrence into its own signature — which is exactly
 * the measurement error the guard-block metric made, one level down.
 */
export function signatureOf(toolName: string, text: string): string {
	const head = text.trim().slice(0, HEAD);
	const cleaned = head
		.replace(/[A-Za-z]:[\\/][^\s'"]+/g, "<path>")
		.replace(/(?:^|\s)\/[^\s'"]+/g, " <path>")
		.replace(/\b\d+\b/g, "<n>")
		.replace(/\s+/g, " ")
		.trim()
		.toLowerCase();
	return `${toolName}: ${cleaned}`;
}

/** Words that carry no identification — English function words only. */
const NOISE = new Set(
	"the a an and or to of in for with on is are was were you your it this that be by at from as not no".split(" "),
);

/**
 * The words of a signature that could identify it in prose.
 *
 * A signature is a lower-cased English tool error; a store row is prose, often Russian.
 * Matching works on the shared Latin tokens (paths, commands, identifiers, the error's
 * own words), and the noise list is only the words English grammar puts everywhere: with
 * them in, “expected array, got string” matched any row containing "got".
 */
export function signatureWords(signature: string): string[] {
	const found = signature.toLowerCase().match(/[a-z_]{3,}/g) ?? [];
	return [...new Set(found.filter((w) => !NOISE.has(w)))];
}

/** Share of those words present in a text, 0 to 1. */
export function coverageOf(words: string[], text: string): number {
	if (words.length === 0) return 0;
	const hay = text.toLowerCase();
	return words.filter((w) => hay.includes(w)).length / words.length;
}

/**
 * What share of a signature's words a store row must contain for the store to "know"
 * about it.
 *
 * Measured against the real store on 2026-12-15: a genuine hit on `direct commits to
 * 'main'` scored 8/9 against #171, while noise (`edit: retryable — file modified since
 * read` matching a row about a UI button) scored 0/8 and 1/8. Half the words separates
 * them; below half it is coincidence of a single token.
 */
export const KNOWN_COVERAGE = 0.5;

/** Whether any of the candidate rows is a genuine match for the signature. */
export function isKnown(signature: string, candidates: Array<{ text: string }>): boolean {
	const words = signatureWords(signature);
	return candidates.some((c) => coverageOf(words, c.text) >= KNOWN_COVERAGE);
}

/**
 * Group failures by signature, counting the ones that were a second attempt at the
 * same thing.
 *
 * What "repeat" has to mean. The first version counted only an *identical* tool call
 * failing twice, and that measured almost nothing: across 259 keeper sessions with
 * failures the median session scored 0.0%, because an agent that fails rarely types
 * the exact same command again — it varies the path, drops a flag, adds a `2>&1`. The
 * 25% pooled figure was one session where a helper process could not start and the
 * agent retried it 1196 times.
 *
 * So a repeat is: after a failure, the agent goes on to fail *the same way again in
 * that session*. Same normalized signature, later in the same session. That is what
 * "did not learn from what it just saw" means in behaviour, and it does not require
 * the retry to be byte-identical.
 */
export function repeatsOf(failures: Failure[]): Repeat[] {
	const rows = new Map<string, Repeat>();
	const seenBySession = new Map<string, Set<string>>();
	for (const f of failures) {
		const seen = seenBySession.get(f.session) ?? new Set<string>();
		seenBySession.set(f.session, seen);
		const isRepeat = seen.has(f.signature);
		seen.add(f.signature);
		const row = rows.get(f.signature) ?? { signature: f.signature, count: 0, repeated: 0 };
		row.count += 1;
		if (isRepeat) row.repeated += 1;
		rows.set(f.signature, row);
	}
	return [...rows.values()].sort((a, b) => b.repeated - a.repeated);
}

/**
 * The share of failures that were a retry of a call that had already failed.
 *
 * Summing this across sessions lets one bad day dominate: a single keeper session on
 * 2026-09-28 produced 1200 failures from one loop (a missing `.venv/Scripts/python.exe`
 * that the agent retried 1196 times), which is 24% of every repeat in the whole corpus.
 * Pooled, that one session moves the figure from 1.9% to 25.4% — the same shape of
 * error as the guard-block rate, where one month's working directory decided the
 * verdict. So the number that gets quoted is the *median session*, and the pooled
 * figure is printed beside it as context rather than as the answer.
 */
export function repeatShare(rows: Repeat[]): number {
	const total = rows.reduce((sum, r) => sum + r.count, 0);
	const repeated = rows.reduce((sum, r) => sum + r.repeated, 0);
	return total === 0 ? 0 : repeated / total;
}

/** Per-session repeat share, so one runaway session cannot decide the verdict. */
export function shareBySession(failures: Failure[]): Array<{ session: string; count: number; repeated: number; share: number }> {
	const bySession = new Map<string, Failure[]>();
	for (const f of failures) {
		const list = bySession.get(f.session) ?? [];
		list.push(f);
		bySession.set(f.session, list);
	}
	const out = [];
	for (const [session, list] of bySession) {
		const repeated = repeatsOf(list).reduce((sum, r) => sum + r.repeated, 0);
		out.push({ session, count: list.length, repeated, share: list.length === 0 ? 0 : repeated / list.length });
	}
	return out.sort((a, b) => b.count - a.count);
}

/** The median of a numeric list, for a figure that survives one outlier. */
export function median(values: number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

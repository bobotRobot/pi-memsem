/**
 * The measurement baseline, in one place.
 *
 * Every number this session produced is only meaningful on one side of a cutoff,
 * and a cutoff passed by hand on each command line is a cutoff that gets mistyped,
 * forgotten, or quietly changed when a run looks bad. So it lives here, in code,
 * and every measurement reads it from here.
 *
 * The mark: pi-memsem 0.6.0, commit b6f4989, 2026-12-09. That release added the
 * `tool_call` recall hook, which injects `pattern`/`discovery` rows when an action
 * with a known trap is about to run. Anything before the mark is "before"; anything
 * at or after is "after".
 *
 * What was true at the mark, measured from 731 session files:
 *
 * - 1630 `git commit` calls, a `memory_search` in the 10 preceding calls in 1 of
 *   them (0.1%), and 0 searches after the 370 guard blocks;
 * - trap #171 ("commits to main are blocked", recorded 2026-09-13) fired 296 times
 *   after being recorded, while ranking first for a properly worded query — so the
 *   store was fine and the model never asked;
 * - 6641 tool failures, 90 signatures repeating 5+ times = 1370 (21%);
 * - store: 2300 keeper observations, 64% passive, 21% with a topic_key; 12 searches
 *   a day against ~150 passive writes a day.
 *
 * The single metric that decides whether 0.6.0 worked is the share of flagged
 * actions that end blocked. Not "did a hint appear" — a live run showed it does —
 * but whether the block rate falls from 370/1630 = 23%.
 */

/**
 * The cutoff: everything at or after this instant is "after the mark".
 *
 * It is the moment the recall hook became live, not midnight of that day. The first
 * version said `2026-12-09T00:00:00`, which counted the seven hours of commits made
 * before `b6f4989` landed as work the hook had influenced. That inflated the "after"
 * sample with pre-hook commits and made the one measurement that matters easier to
 * misread.
 */
export const MARK = "2026-12-09T17:27:03";

/** Facts measured at MARK, so a report can show the comparison without a lookup. */
export const BASELINE = {
	commits: 1630,
	commitsWithPriorSearch: 1,
	commitsBlocked: 370,
	blockRatePct: 23,
	trapFiringsAfterRecord: 296,
	toolFailures: 6641,
	repeatFailures: 1370,
	repeatFailurePct: 21,
	keeperObservations: 2300,
	keeperPassivePct: 64,
	keeperWithTopicPct: 21,
};

/**
 * Compare a timestamp against the mark.
 *
 * Returns "before" for anything earlier, "after" for the mark and later, and
 * "unknown" when the timestamp cannot be parsed — which must not be silently
 * counted as either, because an entry with no timestamp would otherwise land in
 * whichever bucket sorts last and bias the result.
 */
export function sideOf(timestamp: string | undefined | null): "before" | "after" | "unknown" {
	if (typeof timestamp !== "string" || timestamp.length < 10) return "unknown";
	const at = Date.parse(timestamp);
	if (Number.isNaN(at)) return "unknown";
	return at >= Date.parse(MARK) ? "after" : "before";
}

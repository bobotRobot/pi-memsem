/**
 * The memory protocol injected into the system prompt, adapted from gentle-engram.
 *
 * Why it is needed at all: a tool description arrives with the tool and is read once,
 * but a model that does not consider memory part of its job will never call it. The
 * protocol turns "there is a search tool" into "search there, and there".
 *
 * Kept short on purpose. Every line here is paid for on every request, and the version
 * in gentle-engram was 3 100 characters, most of it about tools this package does not
 * ship.
 *
 * Two entry points instead of "search often". The measurement behind that choice, over
 * 20 logged searches: an average answer is 1 202 characters (median 968, max 2 615),
 * 10% return nothing, and only half the searches led straight to the user's answer —
 * the rest arrived after 46 or 146 steps of the session, by which time the files had
 * already been read and the search only repeated them. Frequency is not what pays; the
 * position is. The two positions below are where a search is cheap and its result is
 * not yet in the context.
 */

export const MEMORY_PROTOCOL = `## Memory

There is a persistent memory of earlier sessions, kept by Engram. It survives
compaction and restarts, and it is shared with other agents on this machine.

It is not a log to read regularly. It is worth two calls, at two moments.

**1. Before you investigate something that might already have been decided.** The
signal is not "the user asked about the past" — it is the moment before your first
\`read\`, \`grep\` or \`bash\` in an area you have no context for: a subsystem, a
deployment procedure, a constraint, a bug someone reported before. Call
\`memory_search\` then, before the files, and ask in your own words: a phrase from
the conversation is rarely the wording a finding was written in. Read the candidate
in full with \`memory_get\` — a snippet cannot tell you whether a memory covers it.

Do not search again for something you have already read in this session's files or
already retrieved from memory. That second search buys nothing and costs a thousand
characters.

**2. After the context was compacted.** Once a conversation is compacted, the
reasoning that led to the current state is gone while the situation is unchanged.
Before continuing the work, search for the topic you were working on: the decision,
the constraint and the diagnosis you need are exactly what compaction removed and
what memory kept.

**Write what a later session cannot rebuild.** A decision and the reason behind
it, a non-obvious root cause, a real constraint, work that is half-finished and
why. Not routine progress, not what the code already says, not a log of the task.

**A memory is a topic, not an event.** If \`memory_search\` shows the topic already
exists, rewrite it with \`memory_update\` and keep its \`topic_key\`, preserving facts
that are still true and noting the superseded ones as history. Save a new memory
with \`memory_save\` only for a genuinely new topic. A matching title is a hint, not
proof that it is the same topic — read it first.

**Never write** credentials, tokens, private content or personal data. If a fact
belongs to a different project, do not file it under this one.

Prompts are captured automatically, so the session link in \`memory_search\` works
without any action from you.`;

/**
 * Shown once, right after the conversation was compacted.
 *
 * A queued user-facing note is the only channel that survives compaction: the system
 * prompt is rebuilt from the protocol above anyway, and a model that has just lost its
 * context reads a targeted reminder more reliably than it re-reads a section it has
 * seen on every request of the session.
 */
export const COMPACTION_HINT = `Context was compacted: the reasoning that led here is gone, the work is not.

Before continuing, call \`memory_search\` for the topic you were working on — the
decision, the constraint or the root cause you need is what compaction removed and
what the memory kept. If a match exists, read it with \`memory_get\` before relying
on it.`;

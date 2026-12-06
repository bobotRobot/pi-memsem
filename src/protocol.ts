/**
 * The memory protocol injected into the system prompt, adapted from gentle-engram.
 *
 * Why it is needed at all: a tool description arrives with the tool and is read once,
 * but a model that does not consider memory part of its job will never call it. The
 * protocol turns "there is a search tool" into "search before re-investigating".
 *
 * Kept short on purpose. Every line here is paid for on every request, and the version
 * in gentle-engram was 3 100 characters, most of it about tools this package does not
 * ship.
 */

export const MEMORY_PROTOCOL = `## Memory

There is a persistent memory of earlier sessions, kept by Engram. It survives
compaction and restarts, and it is shared with other agents on this machine.

**Search before you re-investigate.** When a question touches earlier work — a
decision, a bug that was already diagnosed, a constraint someone stated — call
\`memory_search\` first. Ask it the question in your own words; a phrase from the
conversation is rarely the phrasing the finding was written in. Then read the
candidate in full with \`memory_get\` before relying on it: a snippet is not enough
to tell whether a memory actually covers the topic.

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

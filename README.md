# pi-memsem

Memory for [Pi](https://pi.dev) over a local [Engram](https://github.com/Gentleman-Programming/engram)
store: keyword ranking, the findings of the session whose prompt matches your question,
and the write tools that used to be `gentle-engram`.

No embedding model, no Python. Search is `node:sqlite` and `FTS5`; writes and prompt
capture go through the Engram daemon, which also replaces `gentle-engram`.

```
pi install npm:pi-memsem
```

## Why this exists

Engram's own `mem_search` requires every word of a query to match, so on real questions it usually returns nothing: **77 of 85** real questions in a production store came back empty. Searching the same store with bm25 over content words answered **74%**, and a full embedding pipeline answered less (**63%**, with a worse first hit). So this package is deliberately lexical.

The one thing keywords cannot do is find a finding that *paraphrases* the question. That gap is what `link` closes: a session's stored prompt is the user's own words, so matching it and then offering that session's findings answered what the question was about, not just what it said.

## What you get

| tool | what it does |
|---|---|
| `memory_search` | ranked results from this directory's project; `mode: "link"` (default) or `"bm25"`; `all_projects: true` to widen |
| `memory_get` | read one memory in full, by id |
| `memory_save` / `memory_update` | write a new topic, or rewrite an existing one by id |
| `memory_search_prompts` | find which session discussed something |
| `memory_context` / `memory_timeline` | recent memory for a project; what was recorded around one row |
| `memory_session_summary`, `memory_save_prompt` | attach a summary or a prompt to this session |
| `memory_delete`, `memory_pin`, `memory_unpin`, `memory_consolidate` | housekeeping |
| `memory_list_projects`, `memory_current_project`, `memory_stats` | what is in the store |
| `memory_compare`, `memory_judge`, `memory_judge_many`, `memory_review` | conflict and review queues |

That is the set `gentle-engram` registered, minus the doctor, which needs state this
package does not maintain. Each one is a row in `src/tools.ts`: one
endpoint, the arguments that belong in its body, and the arguments that belong in its
query string.

Example:

```
memory_search("why did the bot go quiet when a photo was sent", limit: 3)
```

```
#306 [fts] [keeper/bugfix] Incident 24.09: "silence" of the Keeper — media message without a handler
   What: …the owner sent a message WITH MEDIA… the bot has no handler for photos/documents…
```

Rows tagged `[link]` come from a session matched by its prompt, not by keywords. When nothing matched lexically the answer says so:

```
no keyword match: these are session neighbours, verify before relying
```

## Ranking

1. **bm25 over content words** of the question, with a Russian/English stopword list. Content words are matched with `\p{L}`, not `\w` — `\w` is ASCII and turns a Russian query into a handful of Latin fragments.
2. **The link.** The question is matched against stored prompts (`user_prompts`). Up to three sessions are taken, and each contributes up to four of its observations, `type = 'passive'` findings first, newest first.
3. **Assembly.** The first three bm25 rows stay exactly where they were, then the linked rows, then the rest of bm25. The first answer never gets worse.
4. **Scope.** The search is restricted to the project of the current directory unless
   `all_projects: true`. Measured on the frozen snapshot, scoping gained 14 cases at
   position ≤ 5 across 176 cases and lost none. Without it a store whose largest project
   holds 2 000 rows answers with that project's rows: searching from a small project
   returned foreign rows in 1, 2 and 5 of 5 answers on three sampled questions.

Measured on frozen copies of a real store, `found in the top 5`:

| cases | bm25 | with the link |
|---|---|---|
| 85 real questions, one project | 0.56 | **0.85** |
| 46 questions, another project | 0.41 | **0.59** |
| 20 paraphrase cases (question vs. finding) | 0.20 | **0.85** |

Scoping to the project is a separate gain, on the same snapshot: +14 cases at position
≤5 and no losses across 176 cases in five sets, with the largest change in the two other
projects (banbook 0.46 → 0.70 found, mumblish 0.25 → 0.62 for bm25).

Also measured, and worth knowing before you trust those numbers: the cases are built from stored prompts, so the link gets help it will not always get in the wild — a user's prompt is usually short ("let's continue with the map"), while the topic lives in the agent's replies. Treat the numbers as an upper bound. On the same cases the link *lost* one case out of 122 at top-5 and changed nothing at top-3.

Rejected after measurement, so you do not have to try it:

- **embeddings**: 0.63 found vs 0.74 for bm25, worse top-1, 2 GB of model, 4 s cold start;
- **re-ranking the linked rows by bm25**: the finding is a paraphrase, so a lexical pass pushes it out (0.50 against 0.85);
- **putting the linked session on top**: top-1 jumps, but six arbitrary rows of that session become "the answer";
- **reciprocal rank fusion of keywords and vectors**: loses top-1 and coverage at the same time.

## What must be installed

| piece | needed for | without it |
|---|---|---|
| **Engram** (`engram` 3.7+) | the store, the daemon, and the schema | no store: search says so and returns nothing |
| a running daemon, `engram serve` | prompt capture and every write tool | search still works; writes report that the daemon is down |
| **this package's** `engram-writer` extension | writing findings (`type = 'passive'`) at the end of a run | the link falls back to the session's newest observations |
| **this package** | the tools | — |

**Search** reads the store directly and opens it read-only. **Writes and prompt capture**
need the daemon (`engram serve`, on `127.0.0.1:7437` by default): the session id that
ties a prompt to the findings written in that turn is minted only by the daemon. Without
it, search still answers; `memory_save` and the rest say so and stop.

You do not need `gentle-engram` to run this. That is the point of the write tools: with
Engram's own MCP server the session is `manual-save-*`, so a finding it writes cannot be
tied to the conversation that produced it and `link` will not find it. Here every write
carries the session this extension registered for the running Pi session.
If `gentle-engram` is still installed, remove it: it registers the same tools under the
`mem_*` names and captures every prompt a second time. Pi would then hold two memory
systems in every prompt, and `mem_search` on its own answers nothing on most real
questions (77 of 85 in a production store).

Pi ships Node ≥ 22.5, which is where `node:sqlite` and TypeScript type stripping come from.
The store is opened **read-only** for search. Writes go over HTTP to the daemon, never
to the file.

The package ships two extensions, and the second one is the reason to install it from
here rather than copying a file around: `memsem.ts` gives the tools, and
`engram-writer.ts` writes what happened in the run as a `type = 'passive'` finding, so
the next `link` search has findings to offer. Without the writer the memory still
answers, but only from keywords.

The writer starts in **`dry`**: it appends the block it would send to a spool file and
transmits nothing. Turn it on per machine:

```bash
mkdir -p ~/.engram/capture-spool && echo on > ~/.engram/capture-spool/mode
```

Modes are `off`, `dry` (default) and `on`. `~/.engram/capture-spool/projects` is an
optional allow-list, one project per line; with no file, every project is written.
Its spool, log and mode file live in the same directory.

Do not keep a second copy of the writer in `~/.pi/agent/extensions/` — two copies write
every finding twice.

The package itself writes only its own cache:
```
~/.pi/agent/cache/memsem/prompts.db      FTS index of stored prompts (rebuilt automatically)
~/.pi/agent/cache/memsem/search-log.jsonl one line per search: query, results, timing
```

Both are local files, no network. Set `MEMSEM_CACHE_DIR` to move them.

## Limitations

- **Engram's schema is not a public API.** The package reads `observations`, `user_prompts` and `observations_fts`. If Engram renames or restructures them, results degrade to empty rather than throwing, but the tools will quietly stop finding things. `memory_stats` is the way to notice.
- **The link needs prompts.** A store with no `user_prompts` rows answers with bm25 only.
- **Nothing is semantic.** A question that shares no content word with the right observation is found only through the session link, if at all.
- **Russian-first tuning.** Stopwords and the measured behaviour come from Russian-language stores. Other languages should work but are unmeasured.

## Development

```bash
git clone https://github.com/bobotRobot/pi-memsem
cd pi-memsem
node --test test/*.test.ts
```

```
src/core.ts                 the ranker: SQL over Engram's tables, no host dependencies
src/engram.ts               HTTP client for the daemon: sessions, prompts, writes
src/tools.ts                endpoint table: one row per tool
src/schemas.ts              tool schemas as plain JSON Schema
src/protocol.ts             the memory protocol injected into the system prompt
extensions/memsem.ts        tool registration and the two lifecycle hooks
test/core.test.ts           ranker behaviour on a synthetic store
test/extension.test.ts      the extension's surface, with a fake ExtensionAPI
```

The tests use a synthetic store on purpose: the real measurement sets contain user prompts and stay in a private repository.

## License

MIT

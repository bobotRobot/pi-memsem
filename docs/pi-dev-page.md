# Memory

> This page is a draft for the Pi documentation site. It belongs in the Pi docs repository as `docs/memory.md`, with the navigation entry shown at the bottom.

[`pi-memsem`](https://github.com/bobotRobot/pi-memsem) gives Pi a persistent memory of past sessions, held by a local [Engram](https://github.com/Gentleman-Programming/engram) store: search across sessions, write findings worth keeping, and recover what a compaction or a restart would otherwise lose.

Pi itself does not store long-term memory. Engram records observations, session summaries and findings in SQLite, and its own search requires every word of a query to match — which on real questions usually returns nothing. This package replaces Engram's Pi integration with a search that works, and keeps the write tools it used to provide.

## Install

```bash
pi install npm:pi-memsem
```

Two things must exist outside the package:

```bash
engram run -d      # the daemon; searches still work without it, writes do not
engram ps          # confirms it is up
```

The package ships one extension and has no runtime dependencies. It is available in every project once installed; `/reload` picks it up without restarting Pi. When the store is absent the tools explain how to point Pi at one instead of failing.

If `gentle-engram` is installed, remove it with `pi remove npm:gentle-engram`: it registers the same tools under `mem_*` names and captures every prompt a second time.

## What the model sees

Three things, and all three matter:

1. **The tools**, listed below.
2. **A memory protocol** injected into the system prompt. Without it a model has no reason to treat memory as part of the job, and a search tool nobody calls is a missing feature. The protocol is short: search before re-investigating, read a candidate in full before updating it, keep one memory per topic, never write secrets.
3. **Automatic prompt capture.** Every user prompt is stored against the session, which is what makes the session link work without the agent doing anything.

## Tools

| Tool | Purpose |
|---|---|
| `memory_search` | Ranked observations for a question. `query`, `limit` (1–20, default 5), `mode` (`link` or `bm25`), `project`, `all_projects`. Scoped to the current directory's project unless `all_projects` is set. |
| `memory_get` | One observation in full, by id. |
| `memory_save` | A new topic: `title`, `content`, `type`, `scope`, `topic_key`, `org`. |
| `memory_update` | Rewrite an existing topic by `id`, preserving what is still true. |
| `memory_search_prompts` | Which session discussed something. |
| `memory_context`, `memory_timeline` | Recent memory for a project; what was recorded around one row. |
| `memory_session_summary`, `memory_save_prompt` | Attach a summary or a prompt to this session. |
| `memory_delete`, `memory_pin`, `memory_unpin`, `memory_consolidate` | Housekeeping. |
| `memory_list_projects`, `memory_current_project`, `memory_stats` | What the store holds. |
| `memory_compare`, `memory_judge`, `memory_judge_many`, `memory_review` | Conflict and review queues. |

`memory_search` returns one block per row:

```
#306 [fts] [keeper/bugfix] Incident 24.09: "silence" of the Keeper — media message without a handler
   What: …the owner sent a message WITH MEDIA… the bot has no handler for photos/documents…
```

The tag after the id says where the row came from. `[fts]` is a keyword match. `[link]` is an observation of a session whose stored prompt matched the question. When no row came from a keyword match, the answer starts with a note:

```
no keyword match: these are session neighbours, verify before relying
```

## How ranking works

1. **Keywords.** Content words of the question are matched against the store's full-text index with bm25. A Russian and English stopword list is applied first. Words are matched with Unicode letters, not the ASCII-only `\w`.
2. **The session link.** The same words are matched against stored prompts. Up to three sessions are kept, and each contributes up to four observations, `type = 'passive'` findings first and newest first.
3. **Assembly.** The first three keyword rows stay in place, then the linked rows, then the remaining keyword rows. `mode: "bm25"` disables the link.

The order is a measurement result, not a preference. On frozen copies of a real store the link raised "found in the top five" from 0.56 to 0.85 on 85 real questions, from 0.41 to 0.59 on 46 questions of another project, and from 0.20 to 0.85 on 20 paraphrase cases, while never changing the first three rows. Re-ranking the linked rows by keywords was tried and lost the paraphrase cases; embeddings answered less than bm25 on the same store.

## Where writes go

Search reads the store directly and opens it read-only. Writes and prompt capture go over HTTP to the daemon, and the reason is not convenience: the session id that ties a prompt to the findings written in that turn is minted only by the daemon. A direct `INSERT` into SQLite does write a row — its full-text triggers fire — but it lands with `sync_id` and `normalized_hash` empty and no session a prompt can be matched against, so the link would never find it.

Engram's own MCP server writes too, but under its own `manual-save-*` session. Measured, not assumed: a session registered beforehand is not picked up, so what that server saves cannot be tied to the conversation that produced it.

## Files and privacy

The package writes two local files and nothing else:

| Path | Contents |
|---|---|
| `~/.pi/agent/cache/memsem/prompts.db` | Full-text index of stored prompts, extended incrementally on each search |
| `~/.pi/agent/cache/memsem/search-log.jsonl` | One line per search: query, row ids, timing |

Both are local. The only network traffic is to `127.0.0.1`, the Engram daemon. The search log holds the queries you ask; delete the file to drop that history.

Prompts are stored in Engram, not in the cache: `content` blocks marked `<private>…</private>` are redacted before storage, and text is truncated at 2 000 characters.

## Limitations

- Engram's schema is not a public API. The package reads `observations`, `user_prompts` and `observations_fts`; if those change, searches return empty rather than erroring. `memory_stats` is how you notice.
- The session link needs `user_prompts` rows, which the package creates as you type.
- The package is lexical. A question that shares no content word with the right observation is found only through the session link, if at all.
- The tuning and the measurements come from Russian-language stores. Other languages work but are unmeasured.
- `memory_doctor`, the passive writer and the session-owned ("satellite") registration are deliberately absent: they need state this package does not maintain.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `ENGRAM_DATA_DIR` | `~/.engram` | Directory holding `engram.db` |
| `ENGRAM_URL` | `http://127.0.0.1:7437` | Where the daemon listens |
| `ENGRAM_BIN` | `engram` | The binary to start when the daemon is down |
| `MEMSEM_CACHE_DIR` | `~/.pi/agent/cache/memsem` | Where the prompt index and search log live |

## See also

- [Extensions](extensions.md) — what an extension can register and intercept
- [Packages](packages.md) — installing and publishing a package
- [MCP](mcp.md) — exposing a server to Pi as tools

## Navigation entry

```json
{
  "title": "Memory",
  "path": "memory.md"
}
```

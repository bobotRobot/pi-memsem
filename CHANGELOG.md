# Changelog

Pi reads this file to show what changed after a package update. Keep version headings in the form `## [x.y.z]`.
## [0.6.5]

The recall hook was costing attention it was meant to save, and the measurements say where.

- **`git merge-base` is not a commit.** The `git commit/merge` pattern `\bgit\s+(?:commit|merge|rebase)\b` matched `git merge-base`: a hyphen is a word boundary. In one keeper week, 31 of 230 hints (13.5%) fired on read-only `merge-base`/log chains and injected the commit warning before nothing. `merge(?!-base)` fixes it; a real `git merge --no-ff` still triggers and both cases are locked by `test/recall.test.ts`.
- **One hint per distinct action per session, not one per last label.** `lastWarned` was a single string, so committing, then running tests, then committing again re-injected the same three lines: 131 of 231 keeper hints since the mark were repeats of a label the session had already received. `warned` is now a `Set` of `session:label`, cleared in `close()` (and `session_start` calls it).
- **Measured 2026-12-21 on keeper, after the mark**: 437 failures in 58 sessions, median session **0.0%** repeated (12.5% before), **0 known repeats** — the store held nothing about a single repeat, and 98 unknown ones were all tool defects (`edit: retryable — file modified since read` 56, `read: windows expected array, got string` 16). Blocked commits 6/138 (4%) against a 23% baseline; all 6 came from the main checkout, 0 from worktrees. Hints reached the model 230 times; the model followed up with `memory_get` in 3.9% of cases.

## [0.6.4]

The repeat metric now answers the question it was built for: did the store already know about the mistake that repeated.

- **`scripts/repeat-rate.mjs` splits repeats by what the store holds.** For each repeated signature it searches Engram and checks the `pattern`/`discovery` rows — the two types the recall hook can inject — against the signature's words. A repeat the store could have offered and did not is a **memory miss**; a repeat nobody ever wrote down is just a new bug.
- **A hit needs real coverage, not one shared word.** Searching by signature returns noise: `edit: retryable — file modified since read` “matched” a row about a UI button. `isKnown` / `coverageOf` in `src/repeats.ts` require **half the signature's words** to appear in the row; measured on the live store the real hit (#171 on `direct commits to 'main'`) covers 8 of 9 words, the noise covers 0 of 8. English grammar words are dropped so `for` and `was` cannot make a match.
- **Result on keeper (2026-12-15)**: before the mark **127 known repeats** — the git-main block, stored in #171 since September, hitting 126 times in one session; after the mark **0 known repeats**, 61 repeats it did not know (the auto-formatter's `edit: retryable` and a mis-shaped `read` call, both tool defects rather than unlearned traps).
- **Sample grew**: 241 failures in 28 sessions became 244 in 29; the median session stays **0.0%** repeated after the mark against 12.5% before it.

## [0.6.3]

The guard-block rate was the wrong metric, and the reason is measured rather than argued: commits launched from a `paseo/worktrees` checkout were blocked **7.5%** of the time, from the main repository **33.7%**. So the number moved when the working directory moved. Keeper's post-mark sample was 41 worktree commits and one main-repo commit — 0 blocked, which a hook doing nothing would also produce with ~4% probability. That is a change of address, not a win.

- **`src/repeats.ts` + `scripts/repeat-rate.mjs`** replace it with a metric the address cannot move: after a tool call fails, does the agent go on to fail *the same way again in that session*. Failures are read from `isError` on the tool result, which the transcript marks honestly (6 795 of 90 292 results across all projects).
- **A signature normalises paths and numbers**, so two instances of one mistake stay one mistake instead of becoming a thousand "distinct" events — the same error the block-rate metric made, one level down.
- **The first definition was also wrong and was measured wrong**: counting only a byte-identical retry gave a **median session of 0.0%** over 259 keeper sessions behind one session that scored 97.9% from a missing `.venv/Scripts/python.exe` retried 1 196 times. An agent retrying rarely types the same command twice. "Same normalized signature later in the same session" is what "did not learn" actually looks like.
- **Reported as a median session, not a pooled total.** Pooled, that one September session carries 25% of every failure in the corpus and moves the figure from 1.9% to 41.7% — which is exactly how the block rate lied.
- **Keeper now reads**: before the mark 4 852 failures in 248 sessions, median session **12.5%** repeated; after it 127 failures in 14 sessions, median session **0.0%**, pooled 12.6%. Fourteen sessions is thin and the report says so; the figure that is actually actionable is the current top signature, `direct commits to 'main'`, at 195 failures with **126 of them a repeat inside one session** — the exact behaviour pre-action recall exists to stop, measured for the first time.

## [0.6.2]

The recall hook was measured and turned out to be wrong in two ways: it searched the wrong project, and the measurement that said it worked was counting the wrong things.

- **Worktrees were searching an empty project.** `projectFor` took the directory's own name, but `git worktree add` names the directory after the branch and writes a `.git` *file* holding `gitdir: D:/projects/keeper/.git/worktrees/keeper-ui`. So the keeper worktrees resolved to `keeper-ui` and `keeper-core`, which hold **0** rows, while the real store has 2 441 under `keeper`. Every pre-action recall fired from a worktree found nothing — including the 12 commits in keeper-ui and 4 in keeper-core. `projectFor` now reads the worktree pointer and names the main repository; a new `mainRepoOf` is the piece that parses it, and it returns null for a plain clone so nothing else changes.
- **The cutoff sat seven hours early.** `MARK` was `2026-12-09T00:00:00`, but the hook only went live in `b6f4989` at **17:27Z** (20:27 MSK). Commits made earlier that same day — before the code existed — were counted as evidence the hook helped. The mark is now that instant, and the test that asserted midnight now asserts the difference, so it cannot drift back.
- **The report counted prose about commits as commits.** `\bgit\s+commit\b` matched the probes used to measure this: `python - <<'PY'` blocks parsing git calls, `pi -p "… git commit …"` prompts, and `git commit --dry-run`. One keeper sample read as 50 commits when 32 were real, with five of the seven "blocked" entries being the measurement itself. `isRealCommit` now requires the words to start a command and rejects nested shells and `--dry-run`.
- **Measured after the fixes**: 26 real `git commit`s after the mark, **0** blocked, against a baseline of 370/1630 = 23%. The sample is still small — the report says a read needs roughly 150 commits — but it is now measuring behaviour instead of arithmetic.
- **Verified from a worktree, not assumed**: with the fix, a lookup from `keeper-ui` resolves to project `keeper` and returns #171, #601, #514 and #742, the trap rows it could not see before.

## [0.6.1]

The measurement baseline lives in code, so it cannot be mistyped or quietly moved.

- **`src/baseline.ts`** holds the cutoff — `2026-12-09T00:00:00`, pi-memsem 0.6.0, commit b6f4989 — and the facts measured at it. Every report reads the mark from here instead of taking `--split` on the command line.
- **`scripts/trap-rate.mjs`** reports the one number that decides whether the recall hook works: the share of watched actions that end blocked, split on the mark. Baseline is `370/1630 = 23%`.
- **First reading, and it is honest about its size**: 43 commits after the mark, 8 blocked = 19% — inside five points of the baseline, so *not enough signal to call it*. A keeper-only slice reads 2/22 = 9%, but 22 commits is even less to stand on. The report says so rather than declaring a win.
- The first version of that report compared an all-actions rate (14%) against a git-commit baseline (23%) and called it a win. That is arithmetic, not behaviour, and the comparison is now restricted to `git commit`, with the all-actions figure printed separately and labelled as not comparable. A test pins the distinction.

## [0.6.0]

Memory now arrives at the moment of action instead of waiting to be asked.

- **The gap this closes, measured.** Across 731 session files there were 1 630 `git commit` calls and a `memory_search` in the ten preceding calls in **one** of them (0.1%). Of 370 commits blocked by a guard, the model went to memory **after** the block **zero** times. The trap “commits to main are blocked” was recorded on 2026-09-13 (#171) and fired **296** times afterwards — while sitting at position 1 for a properly worded query. The store and the ranker were fine; the protocol was never consulted at the moment that mattered, because by the time a tool call is chosen the decision is already made.
- **A `tool_call` hook looks up the action, not the task.** For commands with a known trap shape (`git commit/merge/rebase`, `git push`, `psql`, package installs, test runners) it searches memory and injects the matching rows with `deliverAs: "steer"`, which lands after the call's tools drain and before the next request — the one window where it can still change what happens next.
- **Only `pattern` and `discovery` rows are injected, at most three, once per action per session.** `decision` is project history, `passive` restates the dialogue, and a hint repeated on every commit becomes noise the model learns to skim.
- **The hint is a reminder, not an order** — “use it if it applies, or ignore it and say why” — because the matched row may not fit the current task.
- Live check on 2026-12-09: a `git commit --dry-run` in keeper produced the hint with #171, #601 and #742, and the model used #742 to conclude that a real commit from that cwd was doomed — and that `git -C` (#601) is a hole it must not use.

## [0.5.1]

The findings writer stops storing rows that cannot answer anything.

- **The request is folded into a finding, not stored as its own row.** Engram saves each `## Key Learnings` bullet as a separate observation, so the request line became a row that only restated the question: measured on 195 logged keeper results, 16 (8%) were such rows, and removing them lifts a substantive top-1 from 83% to 97%. The words stay — without them a terse finding is unfindable from a vague prompt (top-1 0.07 on 43 real turns) — but inside the first bullet.
- **`NARRATION` was inert and is fixed.** Every pattern used `\b`, which in JavaScript is ASCII-only, so `\bпроверяю` never matched Cyrillic. Measured: not one of the intention sentences was caught, and they were stored as findings. Letter lookarounds replace the boundaries, and the bare `теперь|сейчас` pattern is gone because it fired on results like "теперь он проверяет dist".
- **A bullet with no concrete hook is dropped.** A finding that names no path, command, identifier or number describes the dialogue: it matches a later question lexically while answering nothing. Measured over 23 586 bullets from 13 507 real keeper turns, 63% carried such a hook; refusing the rest raises it to **84%** while keeping 13 313 blocks (1.4% lost). A block that loses every bullet keeps one sentence rather than vanishing.
- **`scripts/store-report.mjs`** reports what the warehouse holds — shape, coverage, where an opened row sat in the list, echo rows, prompt reuse, concreteness — read-only from `engram.db` and the search log. `scripts/measure-concrete.mjs` and `scripts/measure-policy.mjs` reproduce the numbers above.



## [0.5.0]

Memory is now recommended at two moments instead of "often".

- **The protocol names two call points.** Before the first `read`/`grep`/`bash` in an area the session has no context for, and after the context was compacted. It also says not to search twice for something already read in the files or already retrieved — measured, repeated searches arrived 46 and 146 steps into a session, after the files had been read.
- **A hint is delivered after compaction** (`session_compact` → `nextTurn`), because compaction removes exactly the reasoning memory kept. Previously the protocol mentioned it only in the always-on prompt.
- **`scripts/measure-memory.mjs`** measures whether the claim holds, from session logs: what the assistant did in its first action after each `memory_search`. Baseline at 0.5.0, 21 searches: 10 (48%) closed the question, 2 read a candidate in full, 4 wrote back, 2 returned nothing, median answer 968 characters.
- Cost, stated rather than hidden: the protocol grew 1 494 → 2 204 characters, about 180 tokens on every request. The hint costs nothing until a compaction happens.

## [0.4.1]

- **`memory_session_summary` works.** Its spec posted to `/observations` without a `title`, and the daemon answers `observation title is required`, so every call failed with that error. The spec now sends a default title `Session summary` and `type: session_summary`. Found in a real keeper session log, not in a test — the tool had never once succeeded.

## [0.4.0]

The passive writer ships with the package, so installing it is enough to get findings.

- **`extensions/engram-writer.ts` is now part of the package.** It used to be a single file on one machine in `~/.pi/agent/extensions/`, which Pi loads automatically — so every other host installed only the search half and reported `findings: 0`. The consequence was not cosmetic: without findings the session link falls back to "the session's newest observations" instead of "the observations of the session whose prompt matched", which is where the measured found@5 gains came from.
- The writer keeps its behaviour and defaults unchanged: mode `off` / `dry` / `on` in `~/.engram/capture-spool/mode`, `dry` when the file is absent, and an optional project allow-list in `~/.engram/capture-spool/projects` where a missing file means every project.
- Fixed a `JSON.parse` in the `engram-writer` command that could throw on a malformed line in the spool; it now reports the bad line instead of failing the command.
- README says to keep exactly one copy of the writer: two copies write every finding twice.

## [0.3.0]

- **`memory_search` is scoped to the current directory's project.** `all_projects: true` widens it to the whole store. Scoping measured +14 cases at position ≤ 5 and no losses across 176 cases in five sets on the frozen snapshot; unscoped, the largest project (2 000 rows) answered three sampled questions from a smaller project with foreign rows in 1, 2 and 5 of 5 results.
- The project is resolved without the daemon (`projectFor` in `src/core.ts`): an explicit `.engram/config.json`, then the repository root's basename, then the directory's own. Search stays usable when the daemon is down.
- `keepProject` binds the id list as one JSON parameter through `json_each` instead of building an `IN (?,?,?)` clause from it.
- The search log records which project a search was scoped to.

## [0.2.1]

- `memory_current_project` sends the caller's `cwd`. Without it the daemon answers about its own directory (`c:\windows\system32`), which is never the project being asked about.
- `memory_get` returns the observation instead of a bare `#id`. Any reply carrying a title or a body used to be collapsed into the id of the row, throwing away the only reason to call it.

## [0.2.0]

Replaces `gentle-engram`: the memory is now written as well as read.

- **Prompt capture.** The `input` hook stores each user prompt against the Engram session of the running Pi session, so `link` has prompts to match. `<private>…</private>` blocks are redacted before storage and the text is truncated at 2 000 characters, the same policy as `gentle-engram`; a repeated turn is not stored twice.
- **Session registration.** The session is registered on demand with `POST /sessions`, carrying the working directory — without it the daemon records its own cwd and a session row becomes impossible to attribute.
- **Eighteen write and housekeeping tools**: `memory_save`, `memory_update`, `memory_get`, `memory_delete`, `memory_pin`, `memory_unpin`, `memory_consolidate`, `memory_search_prompts`, `memory_context`, `memory_timeline`, `memory_session_summary`, `memory_save_prompt`, `memory_suggest_topic`, `memory_list_projects`, `memory_current_project`, `memory_compare`, `memory_judge`, `memory_judge_many`, `memory_review`, `memory_session_start`, `memory_session_end`. Each is one row in `src/tools.ts`.
- **The memory protocol** is injected into the system prompt (`src/protocol.ts`): search before re-investigating, read before updating, one topic rather than one event, never write secrets.
- `memory_save` sends `type: "manual"` and `scope: "project"` when they are omitted, because an empty type hides the row from type filters.
- `memory_stats` reports whether the daemon answers.

### Why writes go through the daemon and not the file

Engram's session id is what ties a prompt to the findings written in that turn. Only the daemon mints it: a direct `INSERT` lands with `sync_id` and `normalized_hash` empty and no session a prompt can be matched against. Engram's own MCP server does write, but under its own `manual-save-*` session, so what it saves is invisible to `link` — measured, not assumed.

Search still reads the store directly and read-only. A missing daemon costs the write tools and prompt capture, not search.

## [0.1.0]

First release.

- `memory_search` over a local Engram store: bm25 on content words, with Unicode word matching and a Russian/English stopword list.
- `link` mode: the findings of sessions whose stored prompt matches the question, inserted after the first three keyword rows.
- `memory_stats`: observations, passive findings, stored prompts, indexed prompts.
- Prompt index in `~/.pi/agent/cache/memsem/prompts.db`, extended incrementally on each search.
- Local search log, one line per query. No network access.
- Read-only access to the store; every Engram table access degrades to an empty result instead of throwing.

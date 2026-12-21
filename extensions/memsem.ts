/**
 * Memory for Pi: search, capture and the write tools.
 *
 * This is the replacement for gentle-engram, and the split is deliberate:
 *
 * - **Search** reads Engram's SQLite store directly (`../src/core.ts`). It is the part
 *   that took the most work to get right, it needs no daemon, and it never blocks a
 *   turn on a socket.
 * - **Writes and prompt capture** go through the Engram daemon over HTTP. The session
 *   id is what ties a prompt to the findings an agent wrote in that turn, and only the
 *   daemon mints it: its own MCP server registers a separate `manual-save-*` session,
 *   so a finding saved that way is invisible to the session link.
 *
 * Install: pi install npm:pi-memsem
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	logSearch,
	openSidecarFor,
	openStore,
	projectFor,
	resolvePaths,
	search,
	stats,
	syncPrompts,
	type Mode,
	type Paths,
} from "../src/core.ts";
import {
	Daemon,
	missingDaemonMessage,
	preparePrompt,
	resolveDaemon,
} from "../src/engram.ts";
import { buildRequest, formatReply, TOOLS } from "../src/tools.ts";
import { SCHEMAS } from "../src/schemas.ts";
import { COMPACTION_HINT, MEMORY_PROTOCOL } from "../src/protocol.ts";
import { actionFor, keepTrap, trapMessage } from "../src/recall.ts";

type SearchParams = {
	query: string;
	limit?: number;
	mode?: "link" | "bm25";
	project?: string;
	all_projects?: boolean;
};

interface Handles {
	store: DatabaseSync;
	sidecar: DatabaseSync | null;
}

/** Per-run context every tool call needs: which directory and which Pi session. */
interface Runtime {
	cwd: string;
	sessionId: string;
}

export default function (pi: ExtensionAPI) {
	const paths: Paths = resolvePaths();
	const daemon = new Daemon(resolveDaemon());
	let handles: Handles | null = null;
	let runtime: Runtime | null = null;

	function connect(): Handles | null {
		if (handles) return handles;
		const store = openStore(paths.store);
		if (!store) return null;
		const sidecar = openSidecarFor(paths.cache);
		if (sidecar) syncPrompts(store, sidecar);
		handles = { store, sidecar };
		return handles;
	}

	function missingStore(): string {
		return (
			`No Engram store at ${paths.store}.\n` +
			"memory_search reads the local Engram database; install and start Engram, " +
			"then run /reload in Pi. Set ENGRAM_DATA_DIR if the store lives elsewhere."
		);
	}

	function remember(ctx: unknown): Runtime {
		const manager = (ctx as { sessionManager?: { getSessionId?: () => string; getCwd?: () => string } })
			?.sessionManager;
		const sessionId = manager?.getSessionId?.() ?? "";
		const cwd = manager?.getCwd?.() ?? (ctx as { cwd?: string })?.cwd ?? process.cwd();
		runtime = { cwd, sessionId: sessionId || `pi-${process.pid}` };
		return runtime;
	}

	/** Resolve the project and the Engram session for one write. */
	async function writeContext(run: Runtime): Promise<{ project: string | null; sessionId: string | null }> {
		const project = await daemon.projectFor(run.cwd, run.sessionId);
		if (!project) return { project: null, sessionId: null };
		const sessionId = await daemon.sessionFor(run.sessionId, project, run.cwd);
		return { project, sessionId };
	}

	pi.registerTool({
		name: "memory_search",
		label: "Memory search",
		description:
			"Search the persistent memory of past sessions: decisions, findings and " +
			"discoveries recorded by Engram. Use it before asking the user to repeat " +
			"themselves or before re-investigating something that may already be known. " +
			"Ranking is keyword-based; `link` also returns findings from the session " +
			"whose stored prompt matches the question.",
		parameters: {
			type: "object",
			properties: {
				query: { type: "string", description: "what to recall, in your own words" },
				limit: { type: "integer", minimum: 1, maximum: 20, default: 5 },
				mode: {
					type: "string",
					enum: ["link", "bm25"],
					default: "link",
					description:
						"link = keywords first, then the matched session's findings; bm25 = keywords only",
				},
				project: {
					type: "string",
					description:
						"restrict to one project; defaults to this directory's project. " +
						"A bare search over the whole store lets a 2 000-row project bury the relevant ones",
				},
				all_projects: {
					type: "boolean",
					default: false,
					description: "search every project instead of only this directory's",
				},
			},
			required: ["query"],
			additionalProperties: false,
		},
		async execute(_toolCallId: string, params: SearchParams) {
			const started = performance.now();
			const conn = connect();
			if (!conn) {
				return { content: [{ type: "text" as const, text: missingStore() }], details: {} };
			}
			const mode = (params.mode ?? "link") as Mode;
			const limit = params.limit ?? 5;
			// Scope to this directory's project unless asked otherwise. Measured on the
			// frozen snapshot: scoping gained 14 cases at position <=5 across 176 cases and
			// lost none, and it is what keeps a 2 000-row project from burying this one.
			const scope = params.all_projects
				? undefined
				: params.project ?? projectFor(runtime?.cwd ?? process.cwd());
			let result = search(conn.store, conn.sidecar, params.query, limit, mode, scope);
			// A project with no memories of its own is not an empty store. Widening here
			// costs nothing when the scope had rows, and without it a fresh directory looks
			// like memory that does not exist.
			let widened = false;
			if (result.results.length === 0 && scope && !params.project) {
				const wider = search(conn.store, conn.sidecar, params.query, limit, mode, undefined);
				if (wider.results.length > 0) {
					result = wider;
					widened = true;
				}
			}
			logSearch(paths.cache, {
				query: params.query,
				mode,
				limit,
				project: scope ?? null,
				ids: result.results.map((r) => r.id),
				ms: performance.now() - started,
			});

			if (result.results.length === 0) {
				const note = widened
					? `nothing in project \`${scope}\`; these are from other projects`
					: result.note;
				return {
					content: [{ type: "text" as const, text: note ?? "nothing found" }],
					details: { results: [], widened },
				};
			}
			const lines = result.results.map((r) => {
				const where = [r.project, r.type].filter(Boolean).join("/");
				return `#${r.id} [${r.via}] ${where ? `[${where}]` : ""} ${r.title}\n   ${r.snippet}`;
			});
			const head = widened
				? `nothing in project \`${scope}\`; these are from other projects\n\n`
				: result.note
					? `${result.note}\n\n`
					: "";
			return {
				content: [{ type: "text" as const, text: head + lines.join("\n\n") }],
				details: { results: result.results, keywordMatch: result.keywordMatch, widened },
			};
		},
	});

	pi.registerTool({
		name: "memory_stats",
		label: "Memory stats",
		description:
			"Show what the local Engram memory contains: observations, passive findings, " +
			"stored prompts and how many prompts are indexed for the session link.",
		parameters: { type: "object", properties: {}, additionalProperties: false },
		async execute() {
			const conn = connect();
			if (!conn) {
				return { content: [{ type: "text" as const, text: missingStore() }], details: {} };
			}
			const health = await daemon.health();
			const s = stats(conn.store, conn.sidecar, paths);
			const text = [
				`store:      ${s.store}${existsSync(s.store) ? "" : " (missing)"}`,
				`cache:      ${s.cache}`,
				`daemon:     ${health ? `${daemon.paths.url} (engram ${health.version ?? "?"})` : `not answering at ${daemon.paths.url}`}`,
				`observations: ${s.observations}`,
				`findings:     ${s.findings} (type=passive)`,
				`prompts:      ${s.prompts} stored, ${s.promptsIndexed} indexed`,
			].join("\n");
			return { content: [{ type: "text" as const, text }], details: { ...s, daemon: !!health } };
		},
	});

	// Every remaining tool is one row of the endpoint table: validate through its
	// schema, resolve the session, call the daemon, render the reply.
	for (const schema of SCHEMAS) {
		const spec = TOOLS[schema.name];
		if (!spec) continue;
		pi.registerTool({
			name: schema.name,
			label: schema.label,
			description: schema.description,
			parameters: schema.parameters,
			async execute(_toolCallId: string, params: Record<string, unknown>) {
				if (!(await daemon.available())) {
					return {
						content: [{ type: "text" as const, text: missingDaemonMessage(daemon.paths) }],
						details: { error: "daemon-unavailable" },
						isError: true,
					};
				}
				const run = runtime ?? remember({ cwd: process.cwd() });
				let built;
				try {
					if (spec.session) {
						const ctx = await writeContext(run);
						if (!ctx.sessionId) {
							return {
								content: [{ type: "text" as const, text: missingDaemonMessage(daemon.paths) }],
								details: { error: "session-unregistered" },
								isError: true,
							};
						}
						built = buildRequest(spec, params, { ...ctx, cwd: run.cwd });
					} else {
						const project = await daemon.projectFor(run.cwd, run.sessionId);
						built = buildRequest(spec, params, { project, sessionId: null, cwd: run.cwd });
					}
				} catch (error) {
					return {
						content: [{ type: "text" as const, text: `${schema.name}: ${(error as Error).message}` }],
						details: { error: "bad-arguments" },
						isError: true,
					};
				}

				const reply = await daemon.get(built.method, built.path, built.body);
				const rendered = formatReply(schema.name, reply);
				if (rendered.isError) daemon.resetAvailability();
				return {
					content: [{ type: "text" as const, text: rendered.text }],
					details: { method: built.method, path: built.path },
					isError: rendered.isError,
				};
			},
		});
	}

	// The protocol is what makes the tools get used: without it the model has to guess
	// that memory exists at all, and a tool nobody calls is a missing feature.
	pi.on("before_agent_start", (event: { systemPrompt?: string }, ctx: unknown) => {
		remember(ctx);
		return { systemPrompt: `${event.systemPrompt ?? ""}\n\n${MEMORY_PROTOCOL}` };
	});

	// The missing link between a recorded trap and the action that trips it.
	//
	// Measured: of 1630 `git commit` calls a memory_search appeared in the ten
	// preceding calls once (0.1%), and after 370 guard blocks the model went to
	// memory zero times. The trap "commits to main are blocked" was recorded on
	// 2026-09-13 and fired 296 times afterwards while sitting at position 1 for a
	// properly worded query — the store works, the model simply never asks. By the
	// time a tool call is being chosen the decision is made, so the protocol cannot
	// help here; the warning has to arrive on its own.
	//
	// `deliverAs: "steer"` puts it in front of the model after this call's tools
	// drain and before the next LLM request, which is the only window where it can
	// still change what the model does next.
	// A Set of `session:label` rather than one string: a single slot only suppressed a
	// repeat when it was the LAST label, so a session alternating commit/tests/psql
	// still got the same three lines over and over (131 extra hints in 231 across the
	// keeper corpus). Cleared in close(), which session_start calls.
	const warned = new Set<string>();
	pi.on("tool_call", (event: { toolName?: string; input?: unknown }, ctx: unknown) => {
		const input = (event.input ?? {}) as { command?: unknown; code?: unknown };
		const command =
			typeof input.command === "string"
				? input.command
				: typeof input.code === "string"
					? input.code
					: null;
		if (command === null) return;
		const action = actionFor(command);
		if (!action) return;
		// One lookup per distinct action per session, not per call: a session runs
		// dozens of commits and repeating the same three lines would be noise that
		// teaches the model to skim past memory.
		const key = `${remember(ctx).sessionId}:${action.label}`;
		if (warned.has(key)) return;
		const conn = connect();
		if (!conn) return;
		warned.add(key);
		const run = remember(ctx);
		try {
			const scope = projectFor(run.cwd);
			const found = search(conn.store, conn.sidecar, action.query, 8, "link", scope ?? undefined);
			const message = trapMessage(action, keepTrap(found.results));
			if (message === null) return;
			pi.sendMessage(
				{ customType: "memsem-recall", content: message, display: true },
				{ deliverAs: "steer" },
			);
		} catch {
			// A recall hint is an optimisation; never let it fail a tool call.
			warned.delete(key);
		}
	});

	// Capture the prompt the way gentle-engram did: the daemon stores it against the
	// registered session, which is what the session link later matches a question to.
	// Capture the prompt the way gentle-engram did: the daemon stores it against the
	// registered session, which is what the session link later matches a question to.
	// The daemon has no dedupe for prompts, so a repeated turn must not store twice.
	let lastCaptured = "";
	pi.on("input", async (event: { text?: string; source?: string }, ctx: unknown) => {
		const run = remember(ctx);
		// An extension-injected message is not something the user typed, so it would
		// pollute the prompt history the session link matches against.
		const text = (event.text ?? "").trim();
		if (event.source === "extension" || text.length <= 10 || text === lastCaptured) {
			return { action: "continue" as const };
		}
		lastCaptured = text;
		if (await daemon.available()) {
			const project = await daemon.projectFor(run.cwd, run.sessionId);
			if (project) {
				const sessionId = await daemon.sessionFor(run.sessionId, project, run.cwd);
				if (sessionId) {
					await daemon.get("POST", "/prompts", {
						session_id: sessionId,
						content: preparePrompt(text),
						project,
					});
				}
			}
		}
		return { action: "continue" as const };
	});

	function close(): void {
		warned.clear();
		runtime = null;
		try {
			handles?.sidecar?.close();
		} catch {
			// Already closed, or never opened.
		}
		try {
			handles?.store.close();
		} catch {
			// Already closed, or never opened.
		}
		handles = null;
	}

	pi.on("session_start", (_event: unknown, ctx: unknown) => {
		close();
		remember(ctx);
	});
	pi.on("session_end", close);

	// Compaction is the second of the protocol's two call points: the reasoning that led
	// to the current state is gone while the state is unchanged, so this is where a
	// search costs little and returns work that is no longer in the context. `nextTurn`
	// delivers it with the next prompt instead of starting a run of its own.
	pi.on("session_compact", (_event: unknown) => {
		pi.sendMessage(
			{
				customType: "memsem-compaction",
				content: COMPACTION_HINT,
				display: false,
			},
			{ deliverAs: "nextTurn" },
		);
	});
}

export { join as _join };

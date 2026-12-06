/**
 * The write half of the memory: the tools gentle-engram used to provide.
 *
 * Why a table instead of 26 near-identical handlers: every tool is the same shape —
 * validate a few fields, call one daemon endpoint, format the reply. The table keeps
 * the endpoints and their arguments in one readable place, so a wrong path is a
 * one-line fix and not a hunt through copied code.
 *
 * Attribution is the reason this exists at all. Engram's own MCP server registers its
 * own `manual-save-*` session, so a finding it writes is not tied to the Pi session
 * that produced it and the session link in `memory_search` cannot find it. Here every
 * write carries the session this extension registered for the running Pi session.
 */

import { queryString, type ApiReply, type Daemon, type HttpMethod } from "./engram.ts";

export interface ToolSpec {
	/** Endpoint, with `:name` substituted from the arguments. */
	path: string;
	method: HttpMethod;
	/** Arguments that travel in the JSON body. */
	body?: string[];
	/** Arguments that travel in the query string, under the key the daemon expects. */
	query?: Record<string, string>;
	/** Arguments promoted into the path. */
	pathParams?: string[];
	/** Inject session_id, and the resolved project when the caller did not name one. */
	session?: boolean;
	/** Add the resolved project as `project` in the query string unless the caller named one. */
	projectQuery?: boolean;
	/** Values to send when the caller left a field out and the daemon needs one. */
	defaults?: Record<string, unknown>;
}

/**
 * Endpoints follow gentle-engram's table, which is itself a thin client of the same
 * daemon. The doctor, the passive writer and the session-owned lifecycle stay out:
 * they need state this package does not maintain.
 */
export const TOOLS: Record<string, ToolSpec> = {
	memory_save: {
		path: "/observations",
		method: "POST",
		body: ["title", "content", "type", "scope", "topic_key", "org", "project"],
		session: true,
		/** The daemon stores an empty type verbatim, which hides the row from type filters. */
		defaults: { type: "manual", scope: "project" },
	},
	memory_update: {
		path: "/observations/:id",
		method: "PATCH",
		pathParams: ["id"],
		body: ["title", "content", "find", "replace", "topic_key"],
		query: { expected_project: "expected_project" },
		session: true,
	},
	memory_delete: {
		path: "/observations/:id",
		method: "DELETE",
		pathParams: ["id"],
		query: { hard_delete: "hard", expected_project: "expected_project" },
	},
	memory_pin: { path: "/observations/:id/pin", method: "PUT", pathParams: ["id"] },
	memory_unpin: { path: "/observations/:id/pin", method: "DELETE", pathParams: ["id"] },
	memory_get: {
		path: "/observations/:id",
		method: "GET",
		pathParams: ["id"],
		query: { include_history: "include_history", history_cursor: "history_cursor" },
	},
	memory_search_prompts: {
		path: "/prompts/search",
		method: "GET",
		query: { query: "q", all_projects: "all_projects", limit: "limit" },
		projectQuery: true,
	},
	memory_context: {
		path: "/context",
		method: "GET",
		query: { scope: "scope", max_bytes: "max_bytes", compact: "compact", older_history: "older_history" },
		projectQuery: true,
	},
	memory_timeline: {
		path: "/timeline",
		method: "GET",
		query: { observation_id: "observation_id", before: "before", after: "after" },
		projectQuery: true,
	},
	memory_list_projects: { path: "/projects", method: "GET", query: { org: "org" } },
	// `cwd` must travel: without it the daemon answers about its own directory
	// (`c:\windows\system32`), which is never the project the caller is in.
	memory_current_project: {
		path: "/project/current",
		method: "GET",
		query: { cwd: "cwd" },
		projectQuery: true,
	},
	memory_stats: { path: "/stats", method: "GET", projectQuery: true },

	memory_save_prompt: {
		path: "/prompts",
		method: "POST",
		body: ["content", "project"],
		session: true,
	},
	memory_session_summary: {
		path: "/observations",
		method: "POST",
		// The daemon rejects POST /observations without a title ("observation title is
		// required"), and the schema never asked for one, so every call failed.
		body: ["title", "content", "project", "type"],
		defaults: { title: "Session summary", type: "session_summary" },
		session: true,
	},
	memory_suggest_topic: {
		path: "/topic-keys/suggest",
		method: "POST",
		body: ["title", "content", "type"],
	},
	memory_consolidate: {
		path: "/observations/consolidate",
		method: "POST",
		body: ["ids_to_delete", "new_title", "new_content", "expected_project", "topic_key", "confirm", "fingerprint"],
	},
	memory_session_start: {
		path: "/sessions",
		method: "POST",
		body: ["id", "directory"],
	},
	memory_session_end: {
		path: "/sessions/:id/end",
		method: "POST",
		pathParams: ["id"],
		body: ["summary"],
	},

	memory_compare: {
		path: "/conflicts/compare",
		method: "POST",
		body: ["memory_id_a", "memory_id_b", "relation", "confidence", "reasoning", "model"],
	},
	memory_judge: {
		path: "/conflicts/judge",
		method: "POST",
		body: ["judgment_id", "relation", "reason", "confidence", "evidence", "session_id"],
	},
	memory_judge_many: {
		path: "/conflicts/judge-many",
		method: "POST",
		body: ["judgments", "session_id"],
	},
	memory_review: {
		path: "/review",
		method: "POST",
		body: ["action", "limit", "observation_id"],
		projectQuery: true,
	},
};

export interface BuildContext {
	/** Project of the current working directory, as the daemon resolved it. */
	project: string | null;
	/** Engram session id registered for this Pi session. */
	sessionId: string | null;
	/** The directory this call is made from. Only sent when a spec asks for it. */
	cwd?: string;
}

export interface BuiltRequest {
	path: string;
	method: HttpMethod;
	body: Record<string, unknown> | undefined;
}

/**
 * Turn tool arguments into one request.
 *
 * Only the keys a spec names are forwarded. An argument the daemon gained after this
 * file was written is dropped rather than sent — the daemon rejects bodies it does not
 * recognise, so "that field did nothing" is the cheaper failure than a refused write.
 */
export function buildRequest(
	spec: ToolSpec,
	args: Record<string, unknown>,
	ctx: BuildContext,
): BuiltRequest {
	const present = (value: unknown) => value !== undefined && value !== null && value !== "";

	let path = spec.path;
	for (const name of spec.pathParams ?? []) {
		const value = args[name];
		if (!present(value)) throw new Error(`${name} is required`);
		path = path.replace(`:${name}`, encodeURIComponent(String(value)));
	}

	const query: Record<string, string | number | boolean> = {};
	for (const [argument, key] of Object.entries(spec.query ?? {})) {
		const value = args[argument];
		if (present(value)) query[key] = value as string | number | boolean;
	}
	// A spec that asks for `cwd` means it from the caller: the daemon otherwise answers
	// about its own working directory, which is never the project being asked about.
	if (Object.values(spec.query ?? {}).includes("cwd") && !present(query.cwd) && ctx.cwd) {
		query.cwd = ctx.cwd;
	}
	if (spec.projectQuery && !present(args.project) && ctx.project) {
		query.project = ctx.project;
	}

	const body: Record<string, unknown> = {};
	for (const [key, fallback] of Object.entries(spec.defaults ?? {})) body[key] = fallback;
	for (const key of spec.body ?? []) {
		const value = args[key];
		if (present(value)) body[key] = value;
	}

	if (spec.session) {
		if (!ctx.sessionId) throw new Error("the Engram session is not registered");
		body.session_id = ctx.sessionId;
		if (!present(body.project) && ctx.project) body.project = ctx.project;
	}

	return {
		path: Object.keys(query).length > 0 ? path + queryString(query) : path,
		method: spec.method,
		body: Object.keys(body).length > 0 ? body : undefined,
	};
}

/** Compact rendering of a daemon reply for a tool result. */
export function formatReply(name: string, reply: ApiReply): { text: string; isError: boolean } {
	if (reply === null) return { text: `${name}: done`, isError: false };
	if ("__error" in reply) {
		return { text: `${name} failed: ${String(reply.__error)}`, isError: true };
	}
	const result = reply.result;
	if (typeof result === "string" && result.trim()) return { text: result, isError: false };
	// An acknowledgement is `{id, status}`; anything with a title or a body is a payload
	// and collapsing it to "#id" throws away the only reason the caller asked.
	const status = typeof reply.status === "string" ? reply.status : null;
	const hasPayload = typeof reply.title === "string" || typeof reply.content === "string";
	if (status && !hasPayload && (typeof reply.id === "number" || typeof reply.id === "string")) {
		return { text: `${name}: #${String(reply.id)} (${status})`, isError: false };
	}
	return { text: `${name}:\n${JSON.stringify(reply, null, 2).slice(0, 4000)}`, isError: false };
}

export type DaemonWriter = Pick<Daemon, "get">;

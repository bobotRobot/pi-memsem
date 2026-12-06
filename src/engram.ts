/**
 * HTTP client for the local Engram daemon.
 *
 * Why HTTP and not SQLite: Engram's session id is the string that ties a prompt to
 * the findings the agent wrote in that turn, and only the daemon mints it. A direct
 * insert can write observations (the FTS triggers fire), but the row lands with
 * sync_id NULL and no session the prompt can be matched against, so `memory_search`
 * in link mode would never connect a question to its answer. The daemon also owns
 * dedupe by normalized_hash and the cloud sync outbox.
 *
 * Everything here is best-effort: a missing daemon, a refused connection or a schema
 * the daemon rejects turns into a `null` result the caller can report, never into an
 * exception thrown across a tool boundary.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

/** gentle-engram truncates saved prompts at this length; matching it keeps the two interchangeable. */
export const PROMPT_LIMIT = 2000;

const PRIVATE_TAG = /<private>[\s\S]*?<\/private>/gi;

export function redactPrivate(text: string): string {
	return text.replace(PRIVATE_TAG, "[REDACTED]");
}

/** Redact first, then truncate: a clipped tag would lose its closing marker and leak. */
export function preparePrompt(text: string): string {
	return redactPrivate(text).slice(0, PROMPT_LIMIT);
}

export interface DaemonPaths {
	url: string;
	bin: string;
}

export function resolveDaemon(env: NodeJS.ProcessEnv = process.env): DaemonPaths {
	const url = (env.ENGRAM_URL || "http://127.0.0.1:7437").replace(/\/+$/, "");
	return { url, bin: env.ENGRAM_BIN || "engram" };
}

export type Query = Record<string, string | number | boolean | undefined | null>;

/**
 * One decoded reply from the daemon.
 *
 * The daemon speaks several shapes (a health object, an id acknowledgement, an
 * error envelope), and callers narrow it with `Daemon.isError` or a field check.
 * Naming the union keeps `unknown` out of every signature that returns it.
 */
export type ApiReply = Record<string, unknown> | ApiError | null;

export interface ApiError {
	__error: string;
	__status: number;
}

export interface HealthReply {
	version?: string;
	status?: string;
	capabilities?: Record<string, unknown>;
}

export interface SavedReply {
	id: number | string;
	status?: string;
}

export type HttpMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

export function queryString(params: Query): string {
	const search = new URLSearchParams();
	for (const [key, value] of Object.entries(params)) {
		if (value === undefined || value === null || value === "") continue;
		search.append(key, String(value));
	}
	const text = search.toString();
	return text ? `?${text}` : "";
}

export class Daemon {
	readonly paths: DaemonPaths;
	private ready: Promise<boolean> | null = null;
	/** Session ids this extension registered, keyed by Pi runtime session. */
	private sessions = new Map<string, string>();
	/** Project resolved per runtime session, so a turn does not re-ask. */
	private projects = new Map<string, string>();

	constructor(paths: DaemonPaths = resolveDaemon()) {
		this.paths = paths;
	}

	private async request(
		path: string,
		init: { method?: string; body?: unknown; timeoutMs?: number } = {},
	): Promise<ApiReply> {
		const method = init.method ?? "GET";
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? 10_000);
		try {
			const response = await fetch(this.paths.url + path, {
				method,
				headers: init.body === undefined ? undefined : { "content-type": "application/json" },
				body: init.body === undefined ? undefined : JSON.stringify(init.body),
				signal: controller.signal,
			});
			if (response.status === 204) return null;
			const text = await response.text();
			const parsed = text ? safeJson(text) : null;
			if (!response.ok) {
				const message =
					parsed && typeof parsed === "object" && "error" in parsed
						? String((parsed as { error: unknown }).error)
						: text.slice(0, 300) || `HTTP ${response.status}`;
				return { __error: message, __status: response.status };
			}
			return parsed;
		} catch {
			return null;
		} finally {
			clearTimeout(timer);
		}
	}

	static isError(value: ApiReply): value is ApiError {
		return !!value && typeof value === "object" && "__error" in value;
	}

	async health(): Promise<HealthReply | null> {
		const value = await this.request("/health", { timeoutMs: 2000 });
		return value && !Daemon.isError(value) ? (value as HealthReply) : null;
	}

	/** Resolve reachability once per process; Pi is long-lived and the daemon rarely moves. */
	async available(): Promise<boolean> {
		this.ready ??= (async () => {
			if (await this.health()) return true;
			// Match gentle-engram: start the daemon when it is installed but not running.
			if (!(await this.spawnDaemon())) return false;
			for (let attempt = 0; attempt < 20; attempt += 1) {
				await sleep(150);
				if (await this.health()) return true;
			}
			return false;
		})();
		return this.ready;
	}

	private async spawnDaemon(): Promise<boolean> {
		try {
			const child = spawn(this.paths.bin, ["serve"], {
				detached: true,
				stdio: "ignore",
				windowsHide: true,
			});
			child.unref();
			child.on("error", () => {});
			return true;
		} catch {
			return false;
		}
	}

	/** Drop a cached reachability verdict, e.g. after the daemon was restarted. */
	resetAvailability(): void {
		this.ready = null;
	}

	async projectFor(cwd: string, runtimeId: string): Promise<string | null> {
		const cached = this.projects.get(runtimeId);
		if (cached) return cached;
		const value = await this.request(`/project/current${queryString({ cwd })}`);
		if (!value || Daemon.isError(value)) return null;
		const project = value.project;
		if (typeof project !== "string" || !project) return null;
		this.projects.set(runtimeId, project);
		return project;
	}

	/**
	 * Register the Pi session with the daemon and cache the id it returns.
	 *
	 * `directory` is not decoration: without it the daemon records its own working
	 * directory, and a session row claiming `c:\windows\system32` cannot be matched
	 * to the project it belongs to by anything that reads the store directly.
	 *
	 * `resume: true` makes the daemon return an existing continuation instead of a
	 * second row, so calling this on every turn is safe and idempotent.
	 */
	async ensureSession(
		runtimeId: string,
		project: string,
		directory: string | null = null,
	): Promise<string | null> {
		const cached = this.sessions.get(runtimeId);
		if (cached) return cached;
		const value = await this.request("/sessions", {
			method: "POST",
			body: {
				id: runtimeId,
				project,
				...(directory ? { directory } : {}),
				ownership_mode: "project_owned",
				resume: true,
			},
		});
		if (!value || Daemon.isError(value)) return null;
		const id = value.id;
		if (typeof id !== "string" || !id) return null;
		this.sessions.set(runtimeId, id);
		return id;
	}

	/** The id a write should land on, registering the session on demand. */
	async sessionFor(runtimeId: string, project: string, directory: string | null = null): Promise<string | null> {
		if (!(await this.available())) return null;
		return this.ensureSession(runtimeId, project, directory);
	}

	forget(runtimeId: string): void {
		this.sessions.delete(runtimeId);
		this.projects.delete(runtimeId);
	}

	get(method: HttpMethod, path: string, body?: unknown, timeoutMs?: number): Promise<ApiReply> {
		return this.request(path, { method, body, timeoutMs });
	}
}

function safeJson(text: string): Record<string, unknown> | null {
	try {
		const parsed: unknown = JSON.parse(text);
		return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export function missingDaemonMessage(paths: DaemonPaths): string {
	return (
		`Engram is not answering at ${paths.url}.\n` +
		"Memory writes and prompt capture need the Engram daemon: run `engram serve` " +
		"(or `engram run -d` for the background daemon), then retry. " +
		"Set ENGRAM_URL if it listens elsewhere."
	);
}

/** True when the daemon binary is on PATH, which is what makes auto-start worth attempting. */
export function daemonInstalled(bin: string): boolean {
	if (bin.includes("/") || bin.includes("\\")) return existsSync(bin);
	return true;
}

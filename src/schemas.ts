/**
 * Tool schemas as plain JSON Schema.
 *
 * Pi validates tool arguments as JSON Schema, so nothing here imports typebox: the
 * package keeps zero runtime dependencies and still loads in a bare `node --test` run
 * that has no host packages on disk.
 *
 * Descriptions are written for the model, not for a docs page: they say when to call
 * the tool, because a tool nobody calls is the same as a missing feature.
 */


export interface ToolSchema {
	name: string;
	label: string;
	description: string;
	parameters: Record<string, unknown>;
}

const str = (description: string): Record<string, unknown> => ({ type: "string", description });
const optionalStr = (description: string): Record<string, unknown> => ({ type: "string", description });
const num = (description: string): Record<string, unknown> => ({ type: "number", description });
const optionalNum = (description: string): Record<string, unknown> => ({ type: "number", description });

function object(
	properties: Record<string, unknown>,
	required: string[] = [],
): Record<string, unknown> {
	return { type: "object", properties, required, additionalProperties: false };
}

export const SCHEMAS: ToolSchema[] = [
	{
		name: "memory_save",
		label: "Memory save",
		description:
			"Persist a durable memory: a decision with its reason, a non-obvious root cause, " +
			"a real constraint, or pending work worth resuming. Search and read first — " +
			"a new topic only. If the topic already exists, use memory_update instead of " +
			"writing a second copy. Never save secrets, private data, or routine progress.",
		parameters: object(
			{
				title: str("Short, searchable title: verb + what"),
				content: str(
					"Structured body. Prefer What / Why / Where / Learned — why it mattered " +
						"and what surprised you is the part a future session cannot rebuild.",
				),
				type: optionalStr("bugfix | decision | architecture | discovery | pattern | config | preference"),
				scope: optionalStr("project (default) | personal | global"),
				topic_key: optionalStr("Stable key for this topic; reuse it through memory_update instead of duplicating"),
				project: optionalStr("Explicit project; defaults to the project of this working directory"),
				org: optionalStr("Free-text grouping axis orthogonal to scope"),
			},
			["title", "content"],
		),
	},
	{
		name: "memory_update",
		label: "Memory update",
		description:
			"Rewrite an existing memory in place, found by id. Preserve every still-valid " +
			"fact and keep its topic_key; record superseded facts as history inside the " +
			"body rather than leaving two competing truths.",
		parameters: object(
			{
				id: num("Observation id from memory_search"),
				expected_project: str("Project that owns the observation; the write fails if it disagrees"),
				title: optionalStr("New title"),
				content: optionalStr("New full content; cannot be combined with find/replace"),
				find: optionalStr("Literal, case-sensitive text to replace everywhere; requires replace"),
				replace: optionalStr("Literal replacement for find"),
				topic_key: optionalStr("Only when the topic itself changed"),
			},
			["id", "expected_project"],
		),
	},
	{
		name: "memory_search_prompts",
		label: "Search stored prompts",
		description:
			"Search the user prompts Engram stored across past sessions. Use it to find " +
			"which session discussed something, then memory_context or memory_search on " +
			"that session's findings.",
		parameters: object(
			{
				query: str("Words to look for in stored prompts"),
				limit: optionalNum("Maximum prompts to return"),
				all_projects: optionalStr("Set to search every project instead of the current one"),
			},
			["query"],
		),
	},
	{
		name: "memory_get",
		label: "Read one memory",
		description:
			"Read one observation in full by id. A search snippet is not enough to decide " +
			"whether a memory already covers a topic, so read before updating.",
		parameters: object(
			{
				id: num("Observation id"),
				include_history: optionalStr("Include prior versions of the same topic"),
				history_cursor: optionalNum("Page through prior versions"),
			},
			["id"],
		),
	},
	{
		name: "memory_context",
		label: "Recent context",
		description:
			"Recent memory for a project: what the last sessions concluded. Useful at the " +
			"start of work on something that was already under way.",
		parameters: object({
			project: optionalStr("Filter by project name"),
			scope: optionalStr("project | personal | global"),
			max_bytes: optionalNum("Cap the size of the reply"),
			compact: optionalStr("Ask Engram to use its compact formatting"),
			older_history: optionalStr("Include an overview of older work"),
		}),
	},
	{
		name: "memory_timeline",
		label: "Memory timeline",
		description: "Show what was recorded around one observation, in order.",
		parameters: object(
			{
				observation_id: num("Observation to centre on"),
				before: optionalNum("How many observations before"),
				after: optionalNum("How many observations after"),
				project: optionalStr("Filter by project"),
			},
			["observation_id"],
		),
	},
	{
		name: "memory_save_prompt",
		label: "Save a prompt",
		description:
			"Store a user prompt in the current session. Prompt capture is automatic; use " +
			"this only to record text that arrived by another route.",
		parameters: object(
			{
				content: str("The prompt text"),
				project: optionalStr("Explicit project"),
			},
			["content"],
		),
	},
	{
		name: "memory_session_summary",
		label: "Session summary",
		description:
			"Attach a summary to the current session. Write it when a stretch of work ends " +
			"and the next session would otherwise have to rediscover what happened.",
		parameters: object(
			{
				content: str("Goal, what was done, what was discovered, what is left"),
				project: optionalStr("Explicit project"),
			},
			["content"],
		),
	},
	{
		name: "memory_suggest_topic",
		label: "Suggest a topic key",
		description: "Ask Engram what topic_key it would propose for a title and body.",
		parameters: object({
			title: str("Proposed title"),
			content: str("Proposed body"),
			type: optionalStr("Observation type"),
		}),
	},
	{
		name: "memory_delete",
		label: "Delete a memory",
		description:
			"Remove an observation. Soft by default, which keeps it recoverable; hard " +
			"removes the row. Check that you mean this one before deleting.",
		parameters: object(
			{
				id: num("Observation id"),
				hard_delete: optionalStr("Hard delete instead of soft"),
				expected_project: optionalStr("Project that owns it; the delete fails if it disagrees"),
			},
			["id"],
		),
	},
	{
		name: "memory_pin",
		label: "Pin a memory",
		description: "Keep one memory at the top of its project so it is not buried by later work.",
		parameters: object({ id: num("Observation id") }, ["id"]),
	},
	{
		name: "memory_unpin",
		label: "Unpin a memory",
		description: "Undo memory_pin, so the memory can be buried by later work again.",
		parameters: object({ id: num("Observation id") }, ["id"]),
	},
	{
		name: "memory_consolidate",
		label: "Consolidate memories",
		description:
			"Merge several memories on one topic into a single survivor, which then carries " +
			"the provenance of every source. Preview with confirm=false before writing.",
		parameters: object({
			ids_to_delete: { type: "array", items: { type: "number" }, description: "At least two distinct observation ids" },
			new_title: str("Title of the surviving memory"),
			new_content: str("Body of the surviving memory"),
			expected_project: str("Project that owns every source"),
			topic_key: optionalStr("Topic key for the survivor"),
			confirm: optionalStr("Set to true only after inspecting the preview"),
			fingerprint: optionalStr("Preview fingerprint returned by confirm=false"),
		}),
	},
	{
		name: "memory_list_projects",
		label: "List projects",
		description: "List every project the memory holds observations for.",
		parameters: object({ org: optionalStr("Filter by org") }),
	},
	{
		name: "memory_current_project",
		label: "Current project",
		description: "Report which Engram project the current working directory maps to.",
		parameters: object({ cwd: optionalStr("Directory to resolve; defaults to this session's cwd") }),
	},
	{
		name: "memory_compare",
		label: "Compare two memories",
		description:
			"Record a verdict about how two memories relate, so a later session does not " +
			"have to rediscover that they agree or conflict.",
		parameters: object(
			{
				memory_id_a: num("First observation id"),
				memory_id_b: num("Second observation id"),
				relation: str("related | compatible | scoped | conflicts_with | supersedes | not_conflict"),
				confidence: num("0.0 to 1.0"),
				reasoning: str("Why this verdict"),
				model: optionalStr("Model that produced the verdict"),
			},
			["memory_id_a", "memory_id_b", "relation", "confidence", "reasoning"],
		),
	},
	{
		name: "memory_judge",
		label: "Judge a conflict",
		description: "Answer a pending conflict relation that Engram raised between two memories.",
		parameters: object(
			{
				judgment_id: str("Pending judgment id"),
				relation: str("related | compatible | scoped | conflicts_with | supersedes | not_conflict"),
				reason: optionalStr("Why"),
				confidence: optionalNum("0.0 to 1.0"),
				evidence: optionalStr("Supporting evidence"),
				session_id: optionalStr("Provenance"),
			},
			["judgment_id", "relation"],
		),
	},
	{
		name: "memory_judge_many",
		label: "Judge conflicts",
		description: "Answer several pending conflict relations in one call.",
		parameters: object({
			judgments: {
				type: "array",
				description: "Items of {judgment_id, relation, reason?, confidence?, evidence?}",
				items: { type: "object" },
			},
			session_id: optionalStr("Shared provenance"),
		}),
	},
	{
		name: "memory_review",
		label: "Review queue",
		description:
			"List memories whose review date has passed, or mark one as reviewed. Use it to " +
			"keep a project's memory from silently going stale.",
		parameters: object({
			action: str("list | mark_reviewed"),
			limit: optionalNum("Maximum entries to list"),
			observation_id: optionalNum("Observation to mark reviewed"),
		}),
	},
	{
		name: "memory_session_start",
		label: "Start a session",
		description: "Register a session with Engram explicitly. Session registration is automatic.",
		parameters: object({
			id: optionalStr("Session id"),
			directory: optionalStr("Working directory"),
		}),
	},
	{
		name: "memory_session_end",
		label: "End a session",
		description: "Close the current Engram session. Pi closes it automatically when the session ends.",
		parameters: object({
			summary: optionalStr("What this session accomplished"),
			id: optionalStr("Session id to close; defaults to the current one"),
		}),
	},
];


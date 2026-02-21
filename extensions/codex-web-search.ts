import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	truncateHead,
} from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { spawn } from "node:child_process";

const DEFAULT_TIMEOUT_MS = 60_000;
const MIN_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_SEARCH_ACTIONS = 6;

const WebSearchParams = Type.Object({
	query: Type.String({ description: "What to search for on the web" }),
	focus: Type.Optional(Type.String({ description: "Optional research focus or constraints" })),
	model: Type.Optional(Type.String({ description: "Optional Codex model override (for example: o4-mini)" })),
	timeoutMs: Type.Optional(
		Type.Number({
			description: "Command timeout in milliseconds (default: 60000)",
			minimum: MIN_TIMEOUT_MS,
			maximum: MAX_TIMEOUT_MS,
			default: DEFAULT_TIMEOUT_MS,
		}),
	),
	maxSearchActions: Type.Optional(
		Type.Number({
			description: "Maximum Codex web_search actions (search/open_page). Lower is faster. Default: 6",
			minimum: 1,
			maximum: 20,
			default: DEFAULT_MAX_SEARCH_ACTIONS,
		}),
	),
});

type CodexSearchEvent = {
	query?: string;
	action?: {
		type?: string;
		query?: string;
		queries?: string[];
		url?: string;
		[key: string]: unknown;
	};
};

interface ParsedCodexOutput {
	assistantMessages: string[];
	webSearchEvents: CodexSearchEvent[];
	usage?: {
		input_tokens?: number;
		cached_input_tokens?: number;
		output_tokens?: number;
	};
}

function parseCodexJsonl(stdout: string): ParsedCodexOutput {
	const assistantMessages: string[] = [];
	const webSearchEvents: CodexSearchEvent[] = [];
	let usage: ParsedCodexOutput["usage"];

	for (const rawLine of stdout.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;

		let event: any;
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}

		if (event?.type === "item.completed" && event?.item?.type === "agent_message") {
			if (typeof event.item.text === "string" && event.item.text.trim().length > 0) {
				assistantMessages.push(event.item.text.trim());
			}
		}

		if (event?.type === "item.completed" && event?.item?.type === "web_search") {
			webSearchEvents.push({
				query: typeof event.item.query === "string" ? event.item.query : undefined,
				action: event.item.action,
			});
		}

		if (event?.type === "turn.completed" && event?.usage) {
			usage = event.usage;
		}
	}

	return { assistantMessages, webSearchEvents, usage };
}

interface CodexRunResult {
	code: number;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	killedForActionLimit: boolean;
	observedSearchActions: number;
	lastAssistantMessage?: string;
}

async function runCodexWithGuards(args: string[], options: {
	signal?: AbortSignal;
	timeoutMs: number;
	maxSearchActions: number;
}): Promise<CodexRunResult> {
	return new Promise((resolve, reject) => {
		const proc = spawn("codex", args, { stdio: ["ignore", "pipe", "pipe"] });

		let stdout = "";
		let stderr = "";
		let buffer = "";
		let observedSearchActions = 0;
		let lastAssistantMessage: string | undefined;
		let timedOut = false;
		let killedForActionLimit = false;
		let settled = false;
		let timeoutTimer: NodeJS.Timeout | undefined;
		let hardKillTimer: NodeJS.Timeout | undefined;
		let abortHandler: (() => void) | undefined;

		const finish = (result: CodexRunResult) => {
			if (settled) return;
			settled = true;
			if (timeoutTimer) clearTimeout(timeoutTimer);
			if (hardKillTimer) clearTimeout(hardKillTimer);
			if (options.signal && abortHandler) options.signal.removeEventListener("abort", abortHandler);
			resolve(result);
		};

		const killProc = () => {
			proc.kill("SIGTERM");
			hardKillTimer = setTimeout(() => proc.kill("SIGKILL"), 1500);
		};

		const processLine = (line: string) => {
			if (!line.trim()) return;
			let event: any;
			try {
				event = JSON.parse(line);
			} catch {
				return;
			}

			if (event?.type === "item.completed" && event?.item?.type === "web_search") {
				observedSearchActions += 1;
				if (observedSearchActions > options.maxSearchActions && !killedForActionLimit) {
					killedForActionLimit = true;
					killProc();
				}
			}

			if (event?.type === "item.completed" && event?.item?.type === "agent_message") {
				const text = event?.item?.text;
				if (typeof text === "string" && text.trim()) lastAssistantMessage = text.trim();
			}
		};

		proc.stdout.on("data", (chunk) => {
			const text = chunk.toString();
			stdout += text;
			buffer += text;
			const lines = buffer.split(/\r?\n/);
			buffer = lines.pop() ?? "";
			for (const line of lines) processLine(line);
		});

		proc.stderr.on("data", (chunk) => {
			stderr += chunk.toString();
		});

		proc.on("error", (error) => {
			if (settled) return;
			if (timeoutTimer) clearTimeout(timeoutTimer);
			if (hardKillTimer) clearTimeout(hardKillTimer);
			if (options.signal && abortHandler) options.signal.removeEventListener("abort", abortHandler);
			reject(error);
		});

		proc.on("close", (code) => {
			if (buffer.trim()) processLine(buffer);
			finish({
				code: code ?? 0,
				stdout,
				stderr,
				timedOut,
				killedForActionLimit,
				observedSearchActions,
				lastAssistantMessage,
			});
		});

		timeoutTimer = setTimeout(() => {
			timedOut = true;
			killProc();
		}, options.timeoutMs);

		abortHandler = () => {
			killProc();
		};
		if (options.signal) {
			if (options.signal.aborted) abortHandler();
			else options.signal.addEventListener("abort", abortHandler, { once: true });
		}
	});
}

export default function (pi: ExtensionAPI) {
	pi.on("before_agent_start", async (event) => {
		return {
			systemPrompt:
				event.systemPrompt +
				"\n\nWhen you need up-to-date or external information, call the web_search tool instead of guessing. Prefer quoting the returned source URLs in your answer.",
		};
	});

	pi.registerTool({
		name: "web_search",
		label: "Web Search (Codex)",
		description:
			"Search the web using Codex's native web search capability. Best for recent facts, news, docs, and anything outside the local repo.",
		parameters: WebSearchParams,

		async execute(_toolCallId, params, signal, onUpdate, _ctx) {
			const query = params.query.trim();
			const focus = params.focus?.trim();
			const model = params.model?.trim();
			const requestedTimeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
			const timeoutMs = Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, requestedTimeoutMs));
			const requestedMaxActions = params.maxSearchActions ?? DEFAULT_MAX_SEARCH_ACTIONS;
			const maxSearchActions = Math.max(1, Math.min(20, Math.floor(requestedMaxActions)));

			if (!query) {
				return {
					content: [{ type: "text", text: "query must not be empty" }],
					isError: true,
				};
			}

			onUpdate?.({
				content: [
					{
						type: "text",
						text: `Running Codex web search (timeout: ${timeoutMs}ms, max actions: ${maxSearchActions})...`,
					},
				],
			});

			const codexPromptParts = [
				"You are answering via web research and must finish quickly.",
				`Query: ${query}`,
				focus
					? `Focus: ${focus}`
					: "Focus: prioritize reliable primary sources and include source URLs.",
				`Hard limit: perform at most ${maxSearchActions} total web_search actions (search + open_page).`,
				"Use as few actions as possible (typically 2-4). Stop as soon as you have enough evidence.",
				"Return concise markdown with: (1) direct answer, (2) 2-5 bullets with source links.",
				"Do not keep exploring once the answer is sufficient.",
			];
			const codexPrompt = codexPromptParts.join("\n\n");

			const args = [
				"exec",
				"--json",
				"--skip-git-repo-check",
				"--sandbox",
				"read-only",
				"-c",
				"tools.web_search=true",
			] as string[];

			if (model) {
				args.push("--model", model);
			}

			args.push(codexPrompt);

			let result: CodexRunResult;
			try {
				result = await runCodexWithGuards(args, { signal, timeoutMs, maxSearchActions });
			} catch (error: any) {
				return {
					content: [{ type: "text", text: `Failed to run codex: ${error?.message || String(error)}` }],
					details: { query, focus, model, timeoutMs, maxSearchActions },
					isError: true,
				};
			}

			const parsed = parseCodexJsonl(result.stdout || "");
			const finalMessage = parsed.assistantMessages.at(-1) || result.lastAssistantMessage;

			if (result.code !== 0 || !finalMessage) {
				const stderr = (result.stderr || "").trim();
				const stdout = (result.stdout || "").trim();
				const stopReason = result.timedOut
					? `Timed out after ${timeoutMs}ms.`
					: result.killedForActionLimit
						? `Stopped after exceeding maxSearchActions=${maxSearchActions}.`
						: undefined;
				const fallback =
					finalMessage || stopReason || stderr || stdout || "Codex returned no output.";
				return {
					content: [{ type: "text", text: fallback }],
					details: {
						query,
						focus,
						model,
						timeoutMs,
						maxSearchActions,
						observedSearchActions: result.observedSearchActions,
						timedOut: result.timedOut,
						killedForActionLimit: result.killedForActionLimit,
						exitCode: result.code,
						stderr,
						webSearchEvents: parsed.webSearchEvents,
						usage: parsed.usage,
					},
					isError: true,
				};
			}

			const truncation = truncateHead(finalMessage, {
				maxLines: DEFAULT_MAX_LINES,
				maxBytes: DEFAULT_MAX_BYTES,
			});

			let text = truncation.content;
			if (truncation.truncated) {
				text += `\n\n[Output truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)})]`;
			}

			return {
				content: [{ type: "text", text }],
				details: {
					query,
					focus,
					model,
					timeoutMs,
					maxSearchActions,
					observedSearchActions: result.observedSearchActions,
					timedOut: result.timedOut,
					killedForActionLimit: result.killedForActionLimit,
					exitCode: result.code,
					webSearchEvents: parsed.webSearchEvents,
					usage: parsed.usage,
				},
			};
		},
	});
}

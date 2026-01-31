import * as path from "node:path";

import { isEditToolResult, isWriteToolResult, type ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import type { Diagnostic } from "vscode-languageserver-protocol";

import { loadLspConfig } from "./config";
import { formatDiagnostics } from "./diagnostics";
import { formatDefinition, formatHover } from "./format";
import { LspServerManager, resolveFilePath } from "./lsp-manager";

function formatStatuses(statuses: { id: string; label: string; running: boolean; pid?: number; command?: string }[]): string {
	if (statuses.length === 0) return "No LSP servers configured.";
	return statuses
		.map((s) => {
			const state = s.running ? `running (pid ${s.pid ?? "?"})` : "stopped";
			return `- ${s.id}: ${s.label} — ${state}${s.command ? ` — ${s.command}` : ""}`;
		})
		.join("\n");
}

export default function (pi: ExtensionAPI) {
	let manager: LspServerManager | null = null;

	async function reloadConfig(ctx: { cwd: string; hasUI: boolean; ui: any }) {
		const cfg = await loadLspConfig(ctx.cwd);
		if (!manager) manager = new LspServerManager(ctx.cwd, cfg);
		else manager.setConfig(cfg);

		if (ctx.hasUI) {
			const statuses = manager.listStatuses();
			ctx.ui.setStatus("lsp", ctx.ui.theme.fg("accent", `LSP: ${statuses.length} configured`));
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		await reloadConfig(ctx);
	});

	pi.on("session_shutdown", async (_event, _ctx) => {
		await manager?.stopAll();
	});

	// Inject LSP errors into the context by appending them to edit/write tool results.
	// This makes the agent immediately aware of diagnostics introduced by its own edits.
	pi.on("tool_result", async (event, ctx) => {
		if (event.isError) return;
		if (!manager) return;
		if (!isEditToolResult(event) && !isWriteToolResult(event)) return;

		const inputPath = event.input?.path;
		if (!inputPath || typeof inputPath !== "string") return;

		const filePath = resolveFilePath(ctx.cwd, inputPath);
		const serverIds = manager.resolveServerIdsForFile(filePath);
		if (serverIds.length === 0) return;

		const blocks: string[] = [];
		for (const serverId of serverIds) {
			let timedOut = false;
			let diagnostics: Diagnostic[] = [];
			try {
				const refreshed = await manager.refreshDiagnostics({ serverId, filePath, timeoutMs: 1500 });
				diagnostics = refreshed.diagnostics;
				timedOut = refreshed.timedOut;
			} catch {
				// If the server can't be started or fails, don't break the main tool result.
				continue;
			}

			const formatted = formatDiagnostics(diagnostics, { onlyErrors: true });
			if (formatted.summary.errors > 0) {
				blocks.push(`Server '${serverId}':\n${formatted.text}`);
			} else if (timedOut) {
				// Only mention timeouts if we otherwise have diagnostics to show.
				// (Noisy to always include.)
			}
		}

		if (blocks.length === 0) return;

		const injection = `\n\n[LSP errors after ${event.toolName} ${inputPath}]\n${blocks.join("\n\n")}`;
		return {
			content: [...event.content, { type: "text", text: injection }],
		};
	});

	pi.registerCommand("lsp", {
		description: "Manage configured LSP servers (list/start/stop/restart/reload-config)",
		handler: async (args, ctx) => {
			await ctx.waitForIdle();
			if (!manager) await reloadConfig(ctx);
			if (!manager) return;

			const parts = (args || "").trim().split(/\s+/).filter(Boolean);
			const sub = parts[0];

			if (!sub) {
				const msg = formatStatuses(manager.listStatuses());
				if (ctx.hasUI) ctx.ui.notify(msg, "info");
				return;
			}

			if (sub === "reload-config") {
				await reloadConfig(ctx);
				if (ctx.hasUI) ctx.ui.notify("Reloaded LSP config", "info");
				return;
			}

			const id = parts[1];
			if (!id) {
				if (ctx.hasUI) ctx.ui.notify(`Usage: /lsp ${sub} <id>`, "warning");
				return;
			}

			if (!manager.getServerConfig(id)) {
				const known = manager.listStatuses().map((s) => s.id).join(", ") || "(none)";
				if (ctx.hasUI) ctx.ui.notify(`Unknown server id '${id}'. Known: ${known}`, "error");
				return;
			}

			if (sub === "start") {
				await manager.start(id);
				if (ctx.hasUI) ctx.ui.notify(`Started LSP '${id}'`, "info");
				return;
			}
			if (sub === "stop") {
				await manager.stop(id);
				if (ctx.hasUI) ctx.ui.notify(`Stopped LSP '${id}'`, "info");
				return;
			}
			if (sub === "restart") {
				await manager.restart(id);
				if (ctx.hasUI) ctx.ui.notify(`Restarted LSP '${id}'`, "info");
				return;
			}

			if (ctx.hasUI) ctx.ui.notify(`Unknown subcommand '${sub}'.`, "warning");
		},
	});

	pi.registerTool({
		name: "lsp_hover",
		label: "LSP Hover",
		description:
			"Get hover information from a configured LSP server for a file position. Lines/characters are 0-based. The server is selected by file extension unless serverId is provided explicitly. If multiple servers match a file extension, you must provide serverId.",
		parameters: Type.Object({
			file: Type.String({ description: "File path (absolute or relative to the project cwd)" }),
			line: Type.Integer({ description: "0-based line number", minimum: 0 }),
			character: Type.Integer({ description: "0-based character offset", minimum: 0 }),
			serverId: Type.Optional(Type.String({ description: "Explicit LSP server id (overrides extension mapping)" })),
		}),
		async execute(_toolCallId, params, _onUpdate, ctx, signal) {
			try {
				if (!manager) await reloadConfig(ctx);
				if (!manager) throw new Error("LSP manager not initialized");

				const filePath = resolveFilePath(ctx.cwd, params.file);
				let serverId = params.serverId;
				if (!serverId) {
					const ids = manager.resolveServerIdsForFile(filePath);
					if (ids.length === 0) {
						const ext = path.extname(filePath) || "(no extension)";
						const known = manager.listKnownExtensions().join(", ");
						throw new Error(
							`No LSP server configured for extension '${ext}'. Configure .pi/lsp.json. Known extensions: ${known || "(none)"}`,
						);
					}
					if (ids.length > 1) {
						throw new Error(
							`Multiple LSP servers are configured for '${path.extname(filePath) || "(no extension)"}': ${ids.join(", ")}. Please specify serverId.`,
						);
					}
					serverId = ids[0]!;
				}

				const hover = await manager.hover({
					serverId,
					filePath,
					line: params.line,
					character: params.character,
					signal,
				});
				const formatted = formatHover(hover);

				return {
					content: [{ type: "text", text: formatted.text }],
					details: { serverId, filePath, hover },
				};
			} catch (e) {
				const msg = e instanceof Error ? e.message : String(e);
				return {
					content: [{ type: "text", text: `LSP hover failed: ${msg}` }],
					details: { error: msg },
					isError: true,
				};
			}
		},
	});

	pi.registerTool({
		name: "lsp_definition",
		label: "LSP Definition",
		description:
			"Find the definition location(s) from a configured LSP server for a file position. Lines/characters are 0-based. The server is selected by file extension unless serverId is provided explicitly. If multiple servers match a file extension, you must provide serverId.",
		parameters: Type.Object({
			file: Type.String({ description: "File path (absolute or relative to the project cwd)" }),
			line: Type.Integer({ description: "0-based line number", minimum: 0 }),
			character: Type.Integer({ description: "0-based character offset", minimum: 0 }),
			serverId: Type.Optional(Type.String({ description: "Explicit LSP server id (overrides extension mapping)" })),
		}),
		async execute(_toolCallId, params, _onUpdate, ctx, signal) {
			try {
				if (!manager) await reloadConfig(ctx);
				if (!manager) throw new Error("LSP manager not initialized");

				const filePath = resolveFilePath(ctx.cwd, params.file);
				let serverId = params.serverId;
				if (!serverId) {
					const ids = manager.resolveServerIdsForFile(filePath);
					if (ids.length === 0) {
						const ext = path.extname(filePath) || "(no extension)";
						const known = manager.listKnownExtensions().join(", ");
						throw new Error(
							`No LSP server configured for extension '${ext}'. Configure .pi/lsp.json. Known extensions: ${known || "(none)"}`,
						);
					}
					if (ids.length > 1) {
						throw new Error(
							`Multiple LSP servers are configured for '${path.extname(filePath) || "(no extension)"}': ${ids.join(", ")}. Please specify serverId.`,
						);
					}
					serverId = ids[0]!;
				}

				const definition = await manager.definition({
					serverId,
					filePath,
					line: params.line,
					character: params.character,
					signal,
				});
				const formatted = formatDefinition(definition);

				return {
					content: [{ type: "text", text: formatted.text }],
					details: { serverId, filePath, definition },
				};
			} catch (e) {
				const msg = e instanceof Error ? e.message : String(e);
				return {
					content: [{ type: "text", text: `LSP definition failed: ${msg}` }],
					details: { error: msg },
					isError: true,
				};
			}
		},
	});
}

import { describe, expect, test } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";

import extension from "../src/extension";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function createFakePi() {
	const handlers = new Map<string, any[]>();
	return {
		handlers,
		on(event: string, handler: any) {
			const arr = handlers.get(event) ?? [];
			arr.push(handler);
			handlers.set(event, arr);
		},
		registerTool() {},
		registerCommand() {},
		registerShortcut() {},
		registerFlag() {},
		getFlag() {
			return undefined;
		},
		registerMessageRenderer() {},
		sendMessage() {},
		sendUserMessage() {},
		appendEntry() {},
		setSessionName() {},
		getSessionName() {
			return undefined;
		},
		setLabel() {},
		exec: async () => ({ stdout: "", stderr: "", code: 0, killed: false }),
		getActiveTools() {
			return [];
		},
		getAllTools() {
			return [];
		},
		setActiveTools() {},
		setModel: async () => false,
		getThinkingLevel() {
			return "off";
		},
		setThinkingLevel() {},
		events: {
			on() {},
			emit() {},
		},
	};
}

describe("extension tool_result diagnostics injection", () => {
	test("appends LSP errors after write tool result", async () => {
		const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-lsp-ext-it-"));
		await mkdir(path.join(cwd, ".pi"), { recursive: true });

		const serverScript = path.join(__dirname, "fixtures", "fake-lsp-server.mjs");
		await writeFile(
			path.join(cwd, ".pi", "lsp.json"),
			JSON.stringify(
				{
					servers: [
						{
							id: "fake",
							command: process.execPath,
							args: [serverScript],
							languageId: "typescript",
							fileExtensions: [".ts"],
							root: ".",
						},
					],
				},
				null,
				2,
			),
		);

		const fileRel = "oops.ts";
		const filePath = path.join(cwd, fileRel);
		await writeFile(filePath, "ERROR\n");

		const pi = createFakePi();
		extension(pi as any);

		const ctx = {
			cwd,
			hasUI: false,
			ui: {},
		};

		// Initialize extension (loads config, prepares manager)
		const startHandlers = pi.handlers.get("session_start") ?? [];
		expect(startHandlers.length).toBeGreaterThan(0);
		for (const h of startHandlers) await h({ type: "session_start" }, ctx);

		// Simulate a successful write tool result
		const toolHandlers = pi.handlers.get("tool_result") ?? [];
		expect(toolHandlers.length).toBeGreaterThan(0);

		let modified: any = undefined;
		for (const h of toolHandlers) {
			modified = await h(
				{
					type: "tool_result",
					toolName: "write",
					toolCallId: "1",
					input: { path: fileRel, content: "ERROR\n" },
					content: [{ type: "text", text: "wrote" }],
					isError: false,
					details: undefined,
				},
				ctx,
			);
		}

		expect(modified?.content?.length).toBeGreaterThan(1);
		const joined = modified.content.map((c: any) => c.text ?? "").join("\n");
		expect(joined).toContain("[LSP errors after write oops.ts]");
		expect(joined).toContain("Server 'fake':");
		expect(joined).toContain("Found ERROR token");

		// Cleanup: stop servers
		const shutdownHandlers = pi.handlers.get("session_shutdown") ?? [];
		for (const h of shutdownHandlers) await h({ type: "session_shutdown" }, ctx);
	});
});

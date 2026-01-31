import { describe, expect, test } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";

import type { LoadedLspConfig } from "../src/config";
import { LspServerManager } from "../src/lsp-manager";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function makeConfig(projectCwd: string): LoadedLspConfig {
	const server = {
		id: "fake",
		label: "Fake LSP",
		command: process.execPath,
		args: [path.join(__dirname, "fixtures", "fake-lsp-server.mjs")],
		languageId: "typescript",
		fileExtensions: [".ts"],
		root: projectCwd,
	};

	const servers = [server];
	const serversById = new Map([[server.id, server]]);
	const serverIdsByExtension = new Map([[".ts", [server.id]]]);

	return {
		servers,
		serversById,
		serverIdsByExtension,
		globalPath: "(test-global)",
		projectPath: "(test-project)",
	};
}

describe("LspServerManager integration", () => {
	test("hover + definition work against a real stdio JSON-RPC server", async () => {
		const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-lsp-it-"));
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		const filePath = path.join(cwd, "foo.ts");
		await writeFile(filePath, "const x = 1;\n");

		const manager = new LspServerManager(cwd, makeConfig(cwd));
		try {
			const hover = await manager.hover({ serverId: "fake", filePath, line: 0, character: 0 });
			expect((hover as any)?.contents).toContain("hover:file://");

			const def = await manager.definition({ serverId: "fake", filePath, line: 0, character: 0 });
			expect(Array.isArray(def)).toBe(true);
			expect((def as any[])[0]?.uri).toContain("file://");
		} finally {
			await manager.stopAll();
		}
	});

	test("refreshDiagnostics observes publishDiagnostics after a file change", async () => {
		const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-lsp-it-"));
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		const filePath = path.join(cwd, "bar.ts");
		await writeFile(filePath, "const ok = true;\n");

		const manager = new LspServerManager(cwd, makeConfig(cwd));
		try {
			// First open produces no errors
			let res = await manager.refreshDiagnostics({ serverId: "fake", filePath, timeoutMs: 1500 });
			expect(res.timedOut).toBe(false);
			expect(res.diagnostics.length).toBe(0);

			// Introduce an error
			await writeFile(filePath, "ERROR\n");
			res = await manager.refreshDiagnostics({ serverId: "fake", filePath, timeoutMs: 1500 });
			expect(res.timedOut).toBe(false);
			expect(res.diagnostics.length).toBeGreaterThanOrEqual(1);
			expect(res.diagnostics[0]?.severity).toBe(1);

			// Remove the error
			await writeFile(filePath, "const ok = true;\n");
			res = await manager.refreshDiagnostics({ serverId: "fake", filePath, timeoutMs: 1500 });
			expect(res.timedOut).toBe(false);
			expect(res.diagnostics.length).toBe(0);
		} finally {
			await manager.stopAll();
		}
	});
});

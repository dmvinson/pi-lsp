import { describe, expect, test } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { mkdtemp, writeFile } from "node:fs/promises";

import { loadLspConfigFromPaths } from "../src/config";

describe("loadLspConfigFromPaths", () => {
	test("allows multiple servers to claim the same extension", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "pi-lsp-test-"));
		const globalPath = path.join(dir, "global.json");
		const projectPath = path.join(dir, "project.json");

		await writeFile(
			globalPath,
			JSON.stringify(
				{
					servers: [
						{
							id: "ts",
							command: "typescript-language-server",
							args: ["--stdio"],
							languageId: "typescript",
							fileExtensions: ["ts"],
						},
					],
				},
				null,
				2,
			),
		);

		await writeFile(
			projectPath,
			JSON.stringify(
				{
					servers: [
						{
							id: "eslint",
							command: "vscode-eslint-language-server",
							args: ["--stdio"],
							languageId: "typescript",
							fileExtensions: [".ts"],
						},
					],
				},
				null,
				2,
			),
		);

		const cfg = await loadLspConfigFromPaths({ globalPath, projectPath });
		expect(cfg.serverIdsByExtension.get(".ts")).toEqual(["ts", "eslint"]);
	});

	test("project overrides global by id but keeps ordering deterministic", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "pi-lsp-test-"));
		const globalPath = path.join(dir, "global.json");
		const projectPath = path.join(dir, "project.json");

		await writeFile(
			globalPath,
			JSON.stringify(
				{
					servers: [
						{
							id: "ts",
							command: "typescript-language-server",
							args: ["--stdio"],
							languageId: "typescript",
							fileExtensions: [".ts"],
						},
						{
							id: "eslint",
							command: "vscode-eslint-language-server",
							args: ["--stdio"],
							languageId: "typescript",
							fileExtensions: [".ts"],
						},
					],
				},
				null,
				2,
			),
		);

		// Override ts command
		await writeFile(
			projectPath,
			JSON.stringify(
				{
					servers: [
						{
							id: "ts",
							command: "tsserver-wrapper",
							args: [],
							languageId: "typescript",
							fileExtensions: [".ts"],
						},
					],
				},
				null,
				2,
			),
		);

		const cfg = await loadLspConfigFromPaths({ globalPath, projectPath });
		expect(cfg.serversById.get("ts")?.command).toBe("tsserver-wrapper");
		expect(cfg.serverIdsByExtension.get(".ts")).toEqual(["ts", "eslint"]);
	});
});

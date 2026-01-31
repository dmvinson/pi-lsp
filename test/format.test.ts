import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import type { Diagnostic, Location } from "vscode-languageserver-protocol";
import { formatDefinition } from "../src/format";
import { formatDiagnostics } from "../src/diagnostics";

describe("formatDefinition", () => {
	test("renders file:// URIs as paths and uses 1-based line/col", () => {
		const filePath = path.join("/tmp", "pi-lsp-test.ts");
		const uri = pathToFileURL(filePath).toString();

		const loc: Location = {
			uri,
			range: {
				start: { line: 1, character: 2 },
				end: { line: 1, character: 10 },
			},
		};

		const out = formatDefinition([loc]);
		expect(out.text).toContain(`${filePath}:2:3`);
	});
});

describe("formatDiagnostics", () => {
	test("filters errors when onlyErrors=true", () => {
		const diags: Diagnostic[] = [
			{
				range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
				severity: 2,
				message: "warning",
			},
			{
				range: { start: { line: 1, character: 2 }, end: { line: 1, character: 3 } },
				severity: 1,
				message: "error msg",
				code: "E123",
			},
		];

		const out = formatDiagnostics(diags, { onlyErrors: true });
		expect(out.summary.errors).toBe(1);
		expect(out.text).toContain("ERROR 2:3 [E123] error msg");
		expect(out.text).not.toContain("warning");
	});
});

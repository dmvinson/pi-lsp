import type { Diagnostic } from "vscode-languageserver-protocol";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	truncateHead,
	truncateLine,
} from "@mariozechner/pi-coding-agent";

export interface DiagnosticsSummary {
	errors: number;
	warnings: number;
	infos: number;
	hints: number;
}

function severityLabel(sev: number | undefined): string {
	if (sev === 1) return "error";
	if (sev === 2) return "warning";
	if (sev === 3) return "info";
	if (sev === 4) return "hint";
	return "unknown";
}

export function summarizeDiagnostics(diagnostics: Diagnostic[]): DiagnosticsSummary {
	let errors = 0;
	let warnings = 0;
	let infos = 0;
	let hints = 0;
	for (const d of diagnostics) {
		switch (d.severity) {
			case 1:
				errors++;
				break;
			case 2:
				warnings++;
				break;
			case 3:
				infos++;
				break;
			case 4:
				hints++;
				break;
		}
	}
	return { errors, warnings, infos, hints };
}

export function formatDiagnostics(
	diagnostics: Diagnostic[],
	options?: { onlyErrors?: boolean; maxItems?: number },
): { text: string; truncated: boolean; summary: DiagnosticsSummary } {
	const onlyErrors = options?.onlyErrors ?? false;
	const maxItems = options?.maxItems ?? 50;

	const filtered = onlyErrors ? diagnostics.filter((d) => d.severity === 1) : diagnostics;
	const summary = summarizeDiagnostics(diagnostics);

	if (filtered.length === 0) {
		return { text: "(no diagnostics)", truncated: false, summary };
	}

	const lines: string[] = [];
	for (const d of filtered.slice(0, maxItems)) {
		const sev = severityLabel(d.severity);
		const line = (d.range?.start?.line ?? 0) + 1;
		const col = (d.range?.start?.character ?? 0) + 1;
		const code = d.code != null ? ` [${String(d.code)}]` : "";
		lines.push(`${sev.toUpperCase()} ${line}:${col}${code} ${d.message}`);
	}

	if (filtered.length > maxItems) {
		lines.push(`... (${filtered.length - maxItems} more)`);
	}

	let text = lines.join("\n");
	const trunc = truncateHead(text, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
	let final = trunc.content;
	if (trunc.truncated) {
		final += `\n\n[diagnostics truncated: ${trunc.outputLines}/${trunc.totalLines} lines, ${formatSize(
			trunc.outputBytes,
		)}/${formatSize(trunc.totalBytes)}]`;
	}

	final = final
		.split("\n")
		.map((l) => truncateLine(l, 2000).text)
		.join("\n");

	return { text: final, truncated: trunc.truncated, summary };
}

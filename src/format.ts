import { fileURLToPath } from "node:url";

import type { Definition, Hover, Location, LocationLink } from "vscode-languageserver-protocol";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	truncateHead,
	truncateLine,
} from "@mariozechner/pi-coding-agent";

function stringifyHoverContents(contents: any): string {
	if (contents == null) return "";
	if (typeof contents === "string") return contents;

	// MarkupContent
	if (typeof contents === "object" && typeof contents.value === "string") {
		return contents.value;
	}

	// MarkedString { language, value }
	if (typeof contents === "object" && typeof contents.language === "string" && typeof contents.value === "string") {
		return `\n\n\`\`\`${contents.language}\n${contents.value}\n\`\`\``;
	}

	if (Array.isArray(contents)) {
		return contents.map((c) => stringifyHoverContents(c)).filter(Boolean).join("\n\n");
	}

	return JSON.stringify(contents, null, 2);
}

export function formatHover(hover: Hover | null): { text: string; truncated: boolean } {
	if (!hover) return { text: "(no hover)", truncated: false };

	let text = stringifyHoverContents((hover as any).contents);
	text = text.trim();
	if (!text) text = "(empty hover)";

	// Keep output LLM-friendly.
	const trunc = truncateHead(text, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
	let final = trunc.content;
	if (trunc.truncated) {
		final += `\n\n[hover truncated: ${trunc.outputLines}/${trunc.totalLines} lines, ${formatSize(trunc.outputBytes)}/${formatSize(
			trunc.totalBytes,
		)}]`;
	}

	// Avoid single extremely long lines (common with minified JSON in hover)
	final = final
		.split("\n")
		.map((line) => truncateLine(line, 2000).text)
		.join("\n");

	return { text: final, truncated: trunc.truncated };
}

function uriToDisplayPath(uri: string): string {
	try {
		if (uri.startsWith("file://")) return fileURLToPath(uri);
		return uri;
	} catch {
		return uri;
	}
}

function toLocations(def: Definition | null): Array<Location | LocationLink> {
	if (!def) return [];
	return Array.isArray(def) ? def : [def];
}

export function formatDefinition(def: Definition | null): { text: string; truncated: boolean } {
	const locs = toLocations(def);
	if (locs.length === 0) return { text: "(no definition)", truncated: false };

	let text = locs
		.map((loc) => {
			// Location
			if ((loc as Location).uri) {
				const l = loc as Location;
				const p = uriToDisplayPath(l.uri);
				const line = (l.range?.start?.line ?? 0) + 1;
				const ch = (l.range?.start?.character ?? 0) + 1;
				return `${p}:${line}:${ch}`;
			}

			// LocationLink
			const ll = loc as LocationLink;
			const p = uriToDisplayPath(ll.targetUri);
			const line = (ll.targetSelectionRange?.start?.line ?? 0) + 1;
			const ch = (ll.targetSelectionRange?.start?.character ?? 0) + 1;
			return `${p}:${line}:${ch}`;
		})
		.join("\n");

	const trunc = truncateHead(text, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
	let final = trunc.content;
	if (trunc.truncated) {
		final += `\n\n[definition list truncated: ${trunc.outputLines}/${trunc.totalLines} lines, ${formatSize(
			trunc.outputBytes,
		)}/${formatSize(trunc.totalBytes)}]`;
	}

	final = final
		.split("\n")
		.map((line) => truncateLine(line, 2000).text)
		.join("\n");

	return { text: final, truncated: trunc.truncated };
}

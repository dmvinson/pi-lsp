#!/usr/bin/env node

import {
	createMessageConnection,
	StreamMessageReader,
	StreamMessageWriter,
} from "vscode-jsonrpc/node.js";

const reader = new StreamMessageReader(process.stdin);
const writer = new StreamMessageWriter(process.stdout);
const connection = createMessageConnection(reader, writer);

/** @type {Map<string, string>} */
const docs = new Map();

function computeDiagnostics(text) {
	if (!text.includes("ERROR")) return [];
	return [
		{
			range: {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 5 },
			},
			severity: 1,
			message: "Found ERROR token",
			code: "FAKE1",
		},
	];
}

function publish(uri) {
	const text = docs.get(uri) ?? "";
	const diagnostics = computeDiagnostics(text);
	connection.sendNotification("textDocument/publishDiagnostics", { uri, diagnostics });
}

connection.onRequest("initialize", () => {
	return {
		capabilities: {
			textDocumentSync: { openClose: true, change: 1 },
			hoverProvider: true,
			definitionProvider: true,
		},
	};
});

connection.onRequest("shutdown", () => null);
connection.onNotification("exit", () => process.exit(0));

connection.onRequest("textDocument/hover", (params) => {
	const uri = params?.textDocument?.uri;
	const pos = params?.position;
	return {
		contents: `hover:${uri}:${pos?.line ?? 0}:${pos?.character ?? 0}`,
	};
});

connection.onRequest("textDocument/definition", (params) => {
	const uri = params?.textDocument?.uri;
	return [
		{
			uri,
			range: {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 1 },
			},
		},
	];
});

connection.onNotification("textDocument/didOpen", (params) => {
	const doc = params?.textDocument;
	if (!doc?.uri) return;
	docs.set(doc.uri, doc.text ?? "");
	publish(doc.uri);
});

connection.onNotification("textDocument/didChange", (params) => {
	const uri = params?.textDocument?.uri;
	const changes = params?.contentChanges;
	if (!uri || !Array.isArray(changes) || changes.length === 0) return;
	const text = changes[0]?.text;
	if (typeof text !== "string") return;
	docs.set(uri, text);
	publish(uri);
});

connection.listen();

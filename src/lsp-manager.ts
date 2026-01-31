import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { promises as fs } from "node:fs";

import {
	createMessageConnection,
	StreamMessageReader,
	StreamMessageWriter,
	type MessageConnection,
} from "vscode-jsonrpc/node.js";

import type {
	Definition,
	Diagnostic,
	Hover,
	InitializeParams,
	InitializeResult,
	Position,
	TextDocumentSyncKind,
} from "vscode-languageserver-protocol";

import type { LspServerConfig, LoadedLspConfig } from "./config";

export interface ServerStatus {
	id: string;
	label: string;
	running: boolean;
	pid?: number;
	command?: string;
}

interface OpenDocumentState {
	version: number;
	text: string;
}

interface RunningServer {
	config: LspServerConfig;
	process: ChildProcessWithoutNullStreams;
	connection: MessageConnection;
	initializeResult: InitializeResult;
	syncKind: TextDocumentSyncKind;
	openDocs: Map<string, OpenDocumentState>; // uri -> state
	diagnosticsByUri: Map<string, Diagnostic[]>;
	/** Monotonic counter per URI updated on each publishDiagnostics */
	diagnosticsSeqByUri: Map<string, number>;
	/** Waiters used by refreshDiagnostics() */
	diagnosticsWaitersByUri: Map<string, Array<{ afterSeq: number; resolve: () => void }>>;
}

function resolveRootUri(projectCwd: string, root?: string): string {
	const rootPath = root
		? path.isAbsolute(root)
			? root
			: path.join(projectCwd, root)
		: projectCwd;
	return pathToFileURL(rootPath).toString();
}

export function resolveFilePath(projectCwd: string, file: string): string {
	return path.isAbsolute(file) ? file : path.join(projectCwd, file);
}

function filePathToUri(filePath: string): string {
	return pathToFileURL(filePath).toString();
}

function positionAt(text: string, offset: number): Position {
	// Simple O(n) scan; fine for typical source file sizes.
	let line = 0;
	let character = 0;
	for (let i = 0; i < offset && i < text.length; i++) {
		const ch = text.charCodeAt(i);
		if (ch === 10 /* \n */) {
			line++;
			character = 0;
		} else {
			character++;
		}
	}
	return { line, character };
}

function coerceSyncKind(init: InitializeResult): TextDocumentSyncKind {
	const tds: any = (init.capabilities as any)?.textDocumentSync;
	if (typeof tds === "number") return tds as TextDocumentSyncKind;
	if (tds && typeof tds === "object" && typeof tds.change === "number") return tds.change;
	// Default to Full. Many servers accept full text changes even if they support incremental,
	// but we still handle incremental in didChange for better compliance.
	return 1; // TextDocumentSyncKind.Full
}

export class LspServerManager {
	private config: LoadedLspConfig;
	private readonly projectCwd: string;
	private servers = new Map<string, RunningServer>();

	constructor(projectCwd: string, config: LoadedLspConfig) {
		this.projectCwd = projectCwd;
		this.config = config;
	}

	setConfig(config: LoadedLspConfig): void {
		this.config = config;
	}

	listStatuses(): ServerStatus[] {
		const statuses: ServerStatus[] = [];
		for (const s of this.config.serversById.values()) {
			const running = this.servers.get(s.id);
			statuses.push({
				id: s.id,
				label: s.label ?? s.id,
				running: Boolean(running),
				pid: running?.process.pid,
				command: s.command,
			});
		}
		statuses.sort((a, b) => a.id.localeCompare(b.id));
		return statuses;
	}

	listKnownExtensions(): string[] {
		return Array.from(this.config.serverIdsByExtension.keys()).sort();
	}

	resolveServerIdsForFile(filePath: string): string[] {
		const ext = path.extname(filePath);
		return this.config.serverIdsByExtension.get(ext) ?? [];
	}

	/**
	 * Convenience for the common case where exactly one server is configured for a file.
	 * Returns null if none OR if multiple servers are configured.
	 */
	resolveServerIdForFile(filePath: string): string | null {
		const ids = this.resolveServerIdsForFile(filePath);
		return ids.length === 1 ? ids[0]! : null;
	}

	getServerConfig(serverId: string): LspServerConfig | undefined {
		return this.config.serversById.get(serverId);
	}

	async start(serverId: string, signal?: AbortSignal): Promise<void> {
		await this.ensureServer(serverId, signal);
	}

	async stop(serverId: string): Promise<void> {
		const running = this.servers.get(serverId);
		if (!running) return;
		this.servers.delete(serverId);

		try {
			await running.connection.sendRequest("shutdown");
		} catch {
			// ignore
		}
		try {
			running.connection.sendNotification("exit");
		} catch {
			// ignore
		}

		try {
			running.connection.dispose();
		} catch {
			// ignore
		}

		try {
			running.process.kill();
		} catch {
			// ignore
		}
	}

	async stopAll(): Promise<void> {
		await Promise.all(Array.from(this.servers.keys()).map((id) => this.stop(id)));
	}

	async restart(serverId: string, signal?: AbortSignal): Promise<void> {
		await this.stop(serverId);
		await this.start(serverId, signal);
	}

	async hover(params: {
		serverId: string;
		filePath: string;
		line: number;
		character: number;
		signal?: AbortSignal;
	}): Promise<Hover | null> {
		const server = await this.ensureServer(params.serverId, params.signal);
		await this.syncFileToServer(server, params.filePath);

		return server.connection.sendRequest("textDocument/hover", {
			textDocument: { uri: filePathToUri(params.filePath) },
			position: { line: params.line, character: params.character },
		});
	}

	async definition(params: {
		serverId: string;
		filePath: string;
		line: number;
		character: number;
		signal?: AbortSignal;
	}): Promise<Definition | null> {
		const server = await this.ensureServer(params.serverId, params.signal);
		await this.syncFileToServer(server, params.filePath);

		return server.connection.sendRequest("textDocument/definition", {
			textDocument: { uri: filePathToUri(params.filePath) },
			position: { line: params.line, character: params.character },
		});
	}

	getDiagnostics(serverId: string, filePath: string): Diagnostic[] {
		const server = this.servers.get(serverId);
		if (!server) return [];
		return server.diagnosticsByUri.get(filePathToUri(filePath)) ?? [];
	}

	/**
	 * Sync a file to the server and wait briefly for publishDiagnostics.
	 * Useful for surfacing diagnostics after edit/write tool calls.
	 */
	async refreshDiagnostics(params: {
		serverId: string;
		filePath: string;
		timeoutMs?: number;
		signal?: AbortSignal;
	}): Promise<{ diagnostics: Diagnostic[]; timedOut: boolean }> {
		const timeoutMs = params.timeoutMs ?? 1000;
		const server = await this.ensureServer(params.serverId, params.signal);
		const uri = filePathToUri(params.filePath);
		const beforeSeq = server.diagnosticsSeqByUri.get(uri) ?? 0;
		const didSync = await this.syncFileToServer(server, params.filePath);
		if (!didSync) {
			return { diagnostics: server.diagnosticsByUri.get(uri) ?? [], timedOut: false };
		}

		const updated = await this.waitForDiagnostics(server, uri, beforeSeq, timeoutMs, params.signal);
		return { diagnostics: server.diagnosticsByUri.get(uri) ?? [], timedOut: !updated };
	}

	// =====================================================================
	// Internals
	// =====================================================================

	private async ensureServer(serverId: string, signal?: AbortSignal): Promise<RunningServer> {
		const existing = this.servers.get(serverId);
		if (existing) return existing;

		const cfg = this.config.serversById.get(serverId);
		if (!cfg) {
			throw new Error(`No LSP server configured with id '${serverId}'.`);
		}

		const child = spawn(cfg.command, cfg.args ?? [], {
			cwd: this.projectCwd,
			env: { ...process.env, ...(cfg.env ?? {}) },
			stdio: "pipe",
		});

		child.on("exit", () => {
			// If the process exits unexpectedly, drop it.
			this.servers.delete(serverId);
		});

		const reader = new StreamMessageReader(child.stdout);
		const writer = new StreamMessageWriter(child.stdin);
		const connection = createMessageConnection(reader, writer);

		const diagnosticsByUri = new Map<string, Diagnostic[]>();
		const diagnosticsSeqByUri = new Map<string, number>();
		const diagnosticsWaitersByUri = new Map<string, Array<{ afterSeq: number; resolve: () => void }>>();
		connection.onNotification("textDocument/publishDiagnostics", (params: any) => {
			if (!params || typeof params.uri !== "string") return;
			const diags = Array.isArray(params.diagnostics) ? (params.diagnostics as Diagnostic[]) : [];
			diagnosticsByUri.set(params.uri, diags);

			const nextSeq = (diagnosticsSeqByUri.get(params.uri) ?? 0) + 1;
			diagnosticsSeqByUri.set(params.uri, nextSeq);

			const waiters = diagnosticsWaitersByUri.get(params.uri);
			if (waiters && waiters.length > 0) {
				const remaining: typeof waiters = [];
				for (const w of waiters) {
					if (nextSeq > w.afterSeq) w.resolve();
					else remaining.push(w);
				}
				if (remaining.length > 0) diagnosticsWaitersByUri.set(params.uri, remaining);
				else diagnosticsWaitersByUri.delete(params.uri);
			}
		});

		connection.listen();

		const initParams: InitializeParams = {
			processId: process.pid,
			rootUri: resolveRootUri(this.projectCwd, cfg.root),
			capabilities: {},
			clientInfo: { name: "pi-lsp", version: "0.1.0" },
		};

		let initializeResult: InitializeResult;
		try {
			initializeResult = await connection.sendRequest("initialize", initParams, signal as any);
		} catch (e) {
			try {
				connection.dispose();
			} catch {}
			try {
				child.kill();
			} catch {}
			throw new Error(
				`Failed to initialize LSP server '${serverId}' (${cfg.command}). ${e instanceof Error ? e.message : String(e)}`,
			);
		}

		try {
			connection.sendNotification("initialized", {});
		} catch {
			// ignore
		}

		const running: RunningServer = {
			config: cfg,
			process: child,
			connection,
			initializeResult,
			syncKind: coerceSyncKind(initializeResult),
			openDocs: new Map(),
			diagnosticsByUri,
			diagnosticsSeqByUri,
			diagnosticsWaitersByUri,
		};

		this.servers.set(serverId, running);
		return running;
	}

	private async syncFileToServer(server: RunningServer, filePath: string): Promise<boolean> {
		const uri = filePathToUri(filePath);
		const text = await fs.readFile(filePath, "utf8");
		const existing = server.openDocs.get(uri);

		if (!existing) {
			server.openDocs.set(uri, { version: 1, text });
			server.connection.sendNotification("textDocument/didOpen", {
				textDocument: {
					uri,
					languageId: server.config.languageId,
					version: 1,
					text,
				},
			});
			return true;
		}

		if (existing.text === text) return false;

		const nextVersion = existing.version + 1;
		existing.version = nextVersion;
		const prevText = existing.text;
		existing.text = text;

		if (server.syncKind === 2 /* TextDocumentSyncKind.Incremental */) {
			const end = positionAt(prevText, prevText.length);
			server.connection.sendNotification("textDocument/didChange", {
				textDocument: { uri, version: nextVersion },
				contentChanges: [
					{
						range: { start: { line: 0, character: 0 }, end },
						text,
					},
				],
			});
		} else {
			server.connection.sendNotification("textDocument/didChange", {
				textDocument: { uri, version: nextVersion },
				contentChanges: [{ text }],
			});
		}

		return true;
	}

	private waitForDiagnostics(
		server: RunningServer,
		uri: string,
		afterSeq: number,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<boolean> {
		const current = server.diagnosticsSeqByUri.get(uri) ?? 0;
		if (current > afterSeq) return Promise.resolve(true);

		return new Promise<boolean>((resolve) => {
			let done = false;
			let timer: ReturnType<typeof setTimeout> | undefined;

			const finish = (value: boolean) => {
				if (done) return;
				done = true;
				if (timer) clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				resolve(value);
			};

			const onAbort = () => finish(false);
			signal?.addEventListener("abort", onAbort, { once: true });

			const waiters = server.diagnosticsWaitersByUri.get(uri) ?? [];
			const waiter = { afterSeq, resolve: () => finish(true) };
			waiters.push(waiter);
			server.diagnosticsWaitersByUri.set(uri, waiters);

			timer = setTimeout(() => {
				// Remove waiter on timeout
				const arr = server.diagnosticsWaitersByUri.get(uri);
				if (arr) {
					const idx = arr.indexOf(waiter);
					if (idx >= 0) arr.splice(idx, 1);
					if (arr.length === 0) server.diagnosticsWaitersByUri.delete(uri);
				}
				finish(false);
			}, timeoutMs);
		});
	}
}

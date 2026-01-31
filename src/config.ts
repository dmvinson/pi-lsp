import * as path from "node:path";
import * as os from "node:os";
import { promises as fs } from "node:fs";

export interface LspServerConfig {
	/** Unique id used in commands/tool calls */
	id: string;
	/** Human-readable label */
	label?: string;
	/** Executable name or absolute path */
	command: string;
	/** Arguments passed to the executable */
	args?: string[];
	/** LSP languageId sent in didOpen */
	languageId: string;
	/** File extensions handled by this server (e.g. [".ts", ".tsx"]) */
	fileExtensions: string[];
	/** Root directory for initialize.rootUri (relative to project cwd or absolute). Defaults to project cwd. */
	root?: string;
	/** Optional extra environment variables */
	env?: Record<string, string>;
}

export interface LspConfigFile {
	servers: LspServerConfig[];
}

export interface LoadedLspConfig {
	/** Servers in deterministic order (global order, with project overrides applied, plus project-only servers appended) */
	servers: LspServerConfig[];
	serversById: Map<string, LspServerConfig>;
	/** Extension (".ts") -> list of server ids (allows multiple servers per extension) */
	serverIdsByExtension: Map<string, string[]>;
	globalPath: string;
	projectPath: string;
}

export function getGlobalLspConfigPath(): string {
	return path.join(os.homedir(), ".pi", "agent", "lsp.json");
}

export function getProjectLspConfigPath(projectCwd: string): string {
	return path.join(projectCwd, ".pi", "lsp.json");
}

async function readJsonFile<T>(filePath: string): Promise<T | null> {
	try {
		const raw = await fs.readFile(filePath, "utf8");
		return JSON.parse(raw) as T;
	} catch (e) {
		if (e instanceof Error) {
			// Missing file is fine.
			if ((e as any).code === "ENOENT") return null;
		}
		throw e;
	}
}

function normalizeExtension(ext: string): string {
	if (!ext.startsWith(".")) return `.${ext}`;
	return ext;
}

function validateServerConfig(server: any, sourcePath: string): LspServerConfig {
	if (!server || typeof server !== "object") {
		throw new Error(`${sourcePath}: server entry must be an object`);
	}
	for (const key of ["id", "command", "languageId"]) {
		if (typeof server[key] !== "string" || server[key].trim().length === 0) {
			throw new Error(`${sourcePath}: server.${key} must be a non-empty string`);
		}
	}
	if (!Array.isArray(server.fileExtensions) || server.fileExtensions.length === 0) {
		throw new Error(`${sourcePath}: server.fileExtensions must be a non-empty array`);
	}
	const fileExtensions = server.fileExtensions.map((e: any) => {
		if (typeof e !== "string" || e.trim().length === 0) {
			throw new Error(`${sourcePath}: server.fileExtensions entries must be non-empty strings`);
		}
		return normalizeExtension(e.trim());
	});

	const args = server.args;
	if (args !== undefined) {
		if (!Array.isArray(args) || !args.every((a: any) => typeof a === "string")) {
			throw new Error(`${sourcePath}: server.args must be an array of strings`);
		}
	}

	const env = server.env;
	if (env !== undefined) {
		if (!env || typeof env !== "object") {
			throw new Error(`${sourcePath}: server.env must be an object of string->string`);
		}
		for (const [k, v] of Object.entries(env)) {
			if (typeof v !== "string") throw new Error(`${sourcePath}: server.env[${k}] must be a string`);
		}
	}

	return {
		id: server.id,
		label: typeof server.label === "string" ? server.label : undefined,
		command: server.command,
		args: args ?? [],
		languageId: server.languageId,
		fileExtensions,
		root: typeof server.root === "string" ? server.root : undefined,
		env: env as Record<string, string> | undefined,
	};
}

function validateConfigFile(data: any, sourcePath: string): LspConfigFile {
	if (data == null) return { servers: [] };
	if (!data || typeof data !== "object") {
		throw new Error(`${sourcePath}: root must be an object`);
	}
	if (!Array.isArray(data.servers)) {
		throw new Error(`${sourcePath}: servers must be an array`);
	}
	return {
		servers: data.servers.map((s: any) => validateServerConfig(s, sourcePath)),
	};
}

export async function loadLspConfigFromPaths(paths: {
	globalPath: string;
	projectPath: string;
}): Promise<LoadedLspConfig> {
	const { globalPath, projectPath } = paths;

	const [globalJson, projectJson] = await Promise.all([
		readJsonFile<LspConfigFile>(globalPath),
		readJsonFile<LspConfigFile>(projectPath),
	]);

	const globalCfg = validateConfigFile(globalJson, globalPath);
	const projectCfg = validateConfigFile(projectJson, projectPath);

	const projectById = new Map(projectCfg.servers.map((s) => [s.id, s] as const));
	const globalIds = new Set(globalCfg.servers.map((s) => s.id));

	// Deterministic merge order:
	// 1) global servers, with project overrides applied in-place
	// 2) project-only servers appended in project order
	const mergedServers: LspServerConfig[] = [];
	for (const s of globalCfg.servers) {
		mergedServers.push(projectById.get(s.id) ?? s);
	}
	for (const s of projectCfg.servers) {
		if (!globalIds.has(s.id)) mergedServers.push(s);
	}

	const serversById = new Map<string, LspServerConfig>();
	for (const s of mergedServers) serversById.set(s.id, s);

	const serverIdsByExtension = new Map<string, string[]>();
	for (const s of mergedServers) {
		for (const ext of s.fileExtensions) {
			const arr = serverIdsByExtension.get(ext) ?? [];
			// Avoid duplicates if config repeats an extension.
			if (!arr.includes(s.id)) arr.push(s.id);
			serverIdsByExtension.set(ext, arr);
		}
	}

	return { servers: mergedServers, serversById, serverIdsByExtension, globalPath, projectPath };
}

/**
 * Loads global + project LSP config, merging by server id (project overrides global).
 */
export async function loadLspConfig(projectCwd: string): Promise<LoadedLspConfig> {
	const globalPath = getGlobalLspConfigPath();
	const projectPath = getProjectLspConfigPath(projectCwd);
	return loadLspConfigFromPaths({ globalPath, projectPath });
}

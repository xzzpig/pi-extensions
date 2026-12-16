import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";

export const __piSubagentsTestShim = true;

export function createEventBus() {
	const listeners = new Map();
	return {
		emit(channel, data) { for (const handler of listeners.get(channel) ?? []) handler(data); },
		on(channel, handler) {
			const list = listeners.get(channel) ?? [];
			list.push(handler);
			listeners.set(channel, list);
			return () => {
				const index = list.indexOf(handler);
				if (index >= 0) list.splice(index, 1);
			};
		},
		clear() { listeners.clear(); },
	};
}

export function getMarkdownTheme() { return {}; }
export function keyText(_keybinding) { return ""; }
export function initTheme() {}
export function getLanguageFromPath(filePath) { return path.extname(String(filePath)).slice(1) || undefined; }
export function highlightCode(source) { return String(source).split("\n"); }
export function convertToLlm(value) { return value; }
export function createReadOnlyTools() {
	// pi-agent-core 0.87 serializes tool declarations on Agent construction, so the
	// stub tools must carry a JSON-serializable parameters schema.
	return ["read", "grep", "find", "ls"].map((name) => ({
		name,
		description: `${name} tool (test shim)`,
		parameters: { type: "object", properties: {}, additionalProperties: false },
	}));
}
export function rawKeyHint(keys, label) { return `${keys} ${label}`; }
export function keyHint(_binding, label) { return label; }

export class DynamicBorder {
	constructor(style = (value) => value) { this.style = style; }
	render(width = 1) { return [this.style("─".repeat(Math.max(1, width)))]; }
	invalidate() {}
}

function writeSession(filePath, header, entries) {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, `${[header, ...entries].map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf-8");
}

function readSession(filePath) {
	const lines = fs.readFileSync(filePath, "utf-8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
	const [header, ...entries] = lines;
	return { header, entries };
}

export class SessionManager {
	constructor(cwd, sessionDir, filePath, header, entries = []) {
		this.cwd = cwd;
		this.sessionDir = sessionDir;
		this.filePath = filePath;
		this.header = header;
		this.entries = entries;
	}

	static create(cwd, sessionDir = path.join(cwd, ".pi", "sessions")) {
		const id = randomUUID();
		return new SessionManager(cwd, sessionDir, path.join(sessionDir, `${id}.jsonl`), { type: "session", version: 1, id, timestamp: new Date().toISOString(), cwd });
	}

	static open(filePath, sessionDir = path.dirname(filePath)) {
		const { header, entries } = readSession(filePath);
		return new SessionManager(header.cwd ?? process.cwd(), sessionDir, filePath, header, entries);
	}

	appendMessage(message) {
		const previous = this.entries.at(-1);
		const id = randomUUID().slice(0, 8);
		this.entries.push({ type: "message", id, parentId: previous?.id ?? null, timestamp: new Date().toISOString(), message });
		if (message?.role === "assistant" || fs.existsSync(this.filePath)) writeSession(this.filePath, this.header, this.entries);
	}

	getSessionFile() { return this.filePath; }
	getLeafId() { return this.entries.at(-1)?.id ?? null; }
	getSessionDir() { return this.sessionDir; }
	getHeader() { return this.header; }
	getEntries() { return this.entries; }
	buildSessionProjection() {
		const entries = this.entries.map((sourceEntry) => ({ sourceEntry, messages: sourceEntry.type === "message" ? [sourceEntry.message] : [] }));
		return { entries, messages: entries.flatMap((entry) => entry.messages), thinkingLevel: "off", model: null };
	}

	createBranchedSession(leafId) {
		const id = randomUUID();
		const branchFile = path.join(this.sessionDir, `${id}.jsonl`);
		const leafIndex = this.entries.findIndex((entry) => entry.id === leafId);
		const entries = leafIndex >= 0 ? this.entries.slice(0, leafIndex + 1) : [...this.entries];
		writeSession(branchFile, { ...this.header, id, parentSession: this.filePath }, entries);
		return branchFile;
	}
}

export class DefaultResourceLoader {}
export class ModelRuntime {}
export class SettingsManager {}

export function createAgentSession() {
	throw new Error("Real Pi session tests require the real @earendil-works/pi-coding-agent package.");
}

// Mock suites install the compaction hook but never run a real session.
export class AgentSession {
	async compact() {
		throw new Error("Compaction tests require the real Pi SDK.");
	}
}

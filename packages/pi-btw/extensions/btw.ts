import {
  createTranscriptState,
  findLatestEntry,
  hasStreamingTranscriptEntry,
  type ToolComponentLookup,
  type TranscriptEntry,
  type TranscriptState,
} from "@xzzpig/pi-components/transcript";
import {
  buildSessionContext,
  copyToClipboard,
  createAgentSession,
  createExtensionRuntime,
  getAgentDir,
  getMarkdownTheme,
  ModelRuntime,
  SessionManager,
  type AgentSession,
  type CreateAgentSessionOptions,
  type AgentSessionEvent,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ResourceLoader,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  type AssistantMessage,
  type Message,
  type ThinkingLevel as AiThinkingLevel,
  type UserMessage,
} from "@earendil-works/pi-ai";
import {
  Box,
  type Component,
  Input,
  Key,
  Markdown,
  Text,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Focusable,
  type KeybindingsManager,
  type KeyId,
  type OverlayHandle,
  type OverlayOptions,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { loadBtwExtensionResources, readBtwExtensionSources, readBtwProviderExtensionSources, readBtwWorkspaceMode } from "./btw-extension-tools";
import {
  BTW_SHORTCUT_TOGGLES,
  buildBtwShortcutHint,
  getBtwShortcutToggleHint,
  resolveBtwShortcutBindings,
  type BtwShortcutAction,
} from "./btw-shortcuts";
import { createBtwSshWorkspace, type BtwSshWorkspace } from "./btw-ssh-workspace";
import {
  BtwToolDisplayAdapter,
  BtwTranscriptDisplay,
  readBtwToolDisplayApi,
} from "./btw-transcript-display";
import { BtwToolComponents } from "./btw-tool-components";
import {
  BTW_OVERLAY_TRANSCRIPT_TOP,
  isBtwSgrMouseSequence,
  mapBtwOverlayTranscriptMouse,
} from "./btw-overlay-interaction";
import { applyBtwTranscriptEvent, createBtwTranscriptMutationTracker } from "./btw-transcript-ingestion";

export { formatToolPreview } from "./btw-plain-result";

export const BTW_COMMANDS = [
  { name: "btw", description: "Continue a side conversation in a focused BTW modal. Add --save to also persist a visible note." },
  { name: "side", description: "Alias for /btw: continue a side conversation in a focused BTW modal." },
  { name: "btw:tangent", description: "Start or continue a contextless BTW tangent in the focused BTW modal." },
  { name: "btw:ask", description: "Ask a read-only side question: inherits main-session context but exposes only read/grep/find/ls tools." },
  { name: "btw:new", description: "Start a fresh BTW thread with main-session context. Optionally ask the first question immediately." },
  { name: "btw:clear", description: "Dismiss the BTW modal/widget and clear the current thread." },
  { name: "btw:copy", description: "Copy the last BTW answer to the clipboard. Add --all to copy the whole thread." },
  { name: "btw:compact", description: "Compact the BTW sub-session context. Optionally pass instructions for the summary." },
  { name: "btw:inject", description: "Inject the full BTW thread into the main agent as a user message." },
  { name: "btw:summarize", description: "Summarize the BTW thread, then inject the summary into the main agent." },
  { name: "btw:model", description: "Show, set, or clear the BTW-only model override." },
  { name: "btw:thinking", description: "Show, set, or clear the BTW-only thinking override." },
] as const;

const BTW_MESSAGE_TYPE = "btw-note";
const BTW_ENTRY_TYPE = "btw-thread-entry";
const BTW_RESET_TYPE = "btw-thread-reset";
const BTW_MODEL_OVERRIDE_TYPE = "btw-model-override";
const BTW_THINKING_OVERRIDE_TYPE = "btw-thinking-override";
const BTW_DEFAULT_THINKING_SHORTCUTS: readonly KeyId[] = [Key.ctrl("t")];
const BTW_THINKING_KEYS_ENV = "PI_BTW_THINKING_KEYS";
const BTW_FOCUS_MODIFIERS = new Set(["ctrl", "shift", "alt", "super"]);
// Mirrors the SpecialKey union in @earendil-works/pi-tui keys.d.ts (lower-cased).
const BTW_FOCUS_SPECIAL_KEYS = new Set([
  "escape", "esc", "enter", "return", "tab", "space", "backspace", "delete", "insert", "clear",
  "home", "end", "pageup", "pagedown", "up", "down", "left", "right",
  "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12",
]);
// Symbols from the SymbolKey union (letters/digits are matched directly).
const BTW_FOCUS_SYMBOL_KEYS = new Set([
  "`", "-", "=", "[", "]", "\\", ";", "'", ",", ".", "/", "!", "@", "#", "$", "%", "^", "&", "*",
  "(", ")", "_", "+", "|", "~", "{", "}", ":", "<", ">", "?",
]);

export function resolveBtwThinkingShortcuts(env: NodeJS.ProcessEnv = process.env): KeyId[] {
  return resolveBtwShortcutList(env[BTW_THINKING_KEYS_ENV], BTW_DEFAULT_THINKING_SHORTCUTS);
}

function resolveBtwShortcutList(
  raw: string | undefined,
  defaults: readonly KeyId[],
): KeyId[] {
  if (typeof raw !== "string" || raw.trim() === "") {
    return [...defaults];
  }

  const seen = new Set<string>();
  const shortcuts: KeyId[] = [];
  for (const part of raw.split(",")) {
    const candidate = part.trim().toLowerCase();
    if (!candidate || seen.has(candidate) || !isValidFocusShortcut(candidate)) {
      continue;
    }
    seen.add(candidate);
    shortcuts.push(candidate as KeyId);
  }

  return shortcuts.length > 0 ? shortcuts : [...defaults];
}

/**
 * Validate a candidate against the pi-tui KeyId grammar: zero or more distinct recognized
 * modifiers followed by exactly one base key (letter, digit, symbol, or named special key).
 * Rejects typos like "cmd+/" or "control+x" and duplicate/empty segments.
 */
export function isValidFocusShortcut(candidate: string): boolean {
  const segments = candidate.split("+");
  const base = segments.pop();
  if (base === undefined || !isValidFocusBaseKey(base)) {
    return false;
  }

  const seen = new Set<string>();
  for (const segment of segments) {
    if (!BTW_FOCUS_MODIFIERS.has(segment) || seen.has(segment)) {
      return false;
    }
    seen.add(segment);
  }

  return true;
}

function isValidFocusBaseKey(base: string): boolean {
  if (base.length === 1) {
    return /[a-z0-9]/.test(base) || BTW_FOCUS_SYMBOL_KEYS.has(base);
  }
  return BTW_FOCUS_SPECIAL_KEYS.has(base);
}

const BTW_THINKING_SHORTCUTS = resolveBtwThinkingShortcuts();
const BTW_SHORTCUT_BINDINGS = resolveBtwShortcutBindings();

function matchesBtwShortcut(data: string, action: BtwShortcutAction): boolean {
  return BTW_SHORTCUT_BINDINGS[action].some((shortcut) => matchesKey(data, shortcut));
}

export type BtwOverlayLayoutMode = "window" | "full";
const BTW_LAYOUT_MODE_CYCLE: readonly BtwOverlayLayoutMode[] = ["window", "full"];

function nextBtwPreset<T>(cycle: readonly T[], current: T): T {
  const index = cycle.indexOf(current);
  return cycle[(index + 1 + cycle.length) % cycle.length];
}

const BTW_SYSTEM_PROMPT = [
  "You are having an aside conversation with the user, separate from their main working session.",
  "If main session messages are provided, they are for context only — that work is being handled by another agent.",
  "If no main session messages are provided, treat this as a fully contextless tangent thread and rely only on the user's words plus your general instructions.",
  "Focus on answering the user's side questions, helping them think through ideas, or planning next steps.",
  "Do not act as if you need to continue unfinished work from the main session unless the user explicitly asks you to prepare something for injection back to it.",
].join(" ");

const BTW_CONTEXT_BOUNDARY_USER_TEXT = [
  "[BTW SESSION BOUNDARY]",
  "You are now in a separate BTW side session. The preceding main-session messages are background context only; any unfinished work there is being handled independently. Do not autonomously start, resume, complete, or take action on that main-session work. Respond only to the user's BTW request and subsequent BTW follow-ups, using the main-session context only when it directly helps. Prepare or return work to the main session only when the user explicitly asks for a handoff.",
].join("\n");

const BTW_SUMMARIZE_SYSTEM_PROMPT =
  "Summarize the side conversation concisely. Preserve key decisions, plans, insights, risks, and action items. Output only the summary.";

const BTW_CONTINUE_THREAD_USER_TEXT = "[The following is a separate side conversation. Continue this thread.]";
const BTW_CONTINUE_THREAD_ASSISTANT_TEXT = "Understood, continuing our side conversation.";

type SessionThinkingLevel = "off" | AiThinkingLevel;
type BtwThreadMode = "contextual" | "tangent" | "readonly";
type SessionModel = NonNullable<ExtensionCommandContext["model"]>;
/**
 * Loose model reference parsed from `/btw:model <provider> <id> <api>` and persisted to
 * session entries. Resolved to a full SessionModel via ctx.modelRegistry.find(...).
 */
type BtwModelRef = Pick<SessionModel, "provider" | "id" | "api">;

type BtwDetails = {
  question: string;
  thinking: string;
  answer: string;
  provider: string;
  model: string;
  api: string;
  thinkingLevel: SessionThinkingLevel;
  timestamp: number;
  usage?: AssistantMessage["usage"];
  workspaceIdentity?: string;
};

type ParsedBtwArgs = {
  question: string;
  save: boolean;
};

type SaveState = "not-saved" | "saved" | "queued";

type BtwResetDetails = {
  timestamp: number;
  mode?: BtwThreadMode;
};

type BtwModelOverrideDetails =
  | ({ timestamp: number; action: "set" } & Pick<SessionModel, "provider" | "id" | "api">)
  | { timestamp: number; action: "clear" };

type BtwThinkingOverrideDetails =
  | { timestamp: number; action: "set"; thinkingLevel: SessionThinkingLevel }
  | { timestamp: number; action: "clear" };

type ResolvedBtwModel = {
  model: SessionModel | null;
  source: "override" | "main" | "none";
  configuredOverride: SessionModel | null;
  fallbackReason?: string;
};

type ResolvedBtwSettings = {
  model: SessionModel | null;
  modelSource: "override" | "main" | "none";
  configuredModelOverride: SessionModel | null;
  thinkingLevel: SessionThinkingLevel;
  thinkingSource: "override" | "main";
  fallbackReason?: string;
};

// Entry and state shapes are owned by @xzzpig/pi-components; these aliases
// keep the historical local names readable without duplicating the structure.
type BtwTranscriptEntry = TranscriptEntry;

type BtwTranscript = BtwTranscriptEntry[];

type BtwTranscriptState = TranscriptState;

type BtwSessionRuntime = {
  session: AgentSession;
  mode: BtwThreadMode;
  subscriptions: Set<() => void>;
  sideThreadStartIndex: number;
  abortPromise?: Promise<void>;
  promptQueue: Promise<void>;
  // Set while a manual /btw:compact runs: pi rejects prompt() for the whole duration of
  // compact(), so new turns queue behind this instead of failing.
  compactionPromise?: Promise<void>;
  hasExtensions: boolean;
  // Compaction rewrites the child's message list, so the seeded offset no longer maps
  // onto the hidden thread. Handoff then falls back to the recorded exchanges.
  compacted?: boolean;
  workspace?: BtwSshWorkspace;
  workspaceIdentity: string;
};

type OverlayRuntime = {
  handle?: OverlayHandle;
  refresh?: () => void;
  close?: () => void;
  finish?: () => void;
  setDraft?: (value: string) => void;
  setDisplay?: (display: BtwTranscriptDisplay) => void;
  theme?: ExtensionContext["ui"]["theme"];
  tui?: TUI;
  closed?: boolean;
};

function isVisibleBtwMessage(message: { role: string; customType?: string }): boolean {
  return message.role === "custom" && message.customType === BTW_MESSAGE_TYPE;
}

function isCustomEntry(entry: unknown, customType: string): entry is { type: "custom"; customType: string; data?: unknown } {
  return !!entry && typeof entry === "object" && (entry as { type?: string }).type === "custom" && (entry as { customType?: string }).customType === customType;
}

function createBtwResourceLoader(
  ctx: ExtensionCommandContext,
  parentSystemPrompt: string,
  tools: readonly string[] | (() => readonly string[]),
  appendSystemPrompt: string[] = [BTW_SYSTEM_PROMPT],
  extensionResources?: ResourceLoader,
  workspaceLabel = `local ${ctx.cwd}`,
): ResourceLoader {
  const extensionsResult = extensionResources?.getExtensions() ?? { extensions: [], errors: [], runtime: createExtensionRuntime() };
  // Keep the parent prompt verbatim: providers such as pi-claude-bridge resolve the
  // child by finding it unchanged inside the child's prompt.
  // Preserve the parent's project/custom instructions, but override capability
  // claims in its rendered prompt and in the history seeded into this child.
  const capabilities = () => {
    const availableTools = typeof tools === "function" ? tools() : tools;
    return [
      "<btw_capabilities>",
      `Workspace for built-in file and shell tools: ${workspaceLabel}.`,
      availableTools.length > 0
        ? `Available tools in this BTW session: ${availableTools.join(", ")}.`
        : "No tools are available in this BTW session.",
      "This capability list is authoritative for this child session.",
      "Tool and skill instructions inherited from the main session may describe tools that are unavailable here.",
      "Previous tool calls in inherited conversation are historical context, not available capabilities.",
      "Only call tools listed above; do not infer additional tools from the main session.",
      "</btw_capabilities>",
    ].join("\n");
  };

  const resourceLoader: ResourceLoader = {
    getExtensions: () => extensionsResult,
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => parentSystemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [...appendSystemPrompt, capabilities()],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async (_options) => {},
  };

  return resourceLoader;
}

async function createBtwModelRuntimeOptions(
  ctx: ExtensionCommandContext,
  model: SessionModel,
): Promise<Pick<CreateAgentSessionOptions, "modelRuntime">> {
  const nativeProvider = ctx.modelRegistry.getRegisteredNativeProvider(model.provider);
  const providerConfig = ctx.modelRegistry.getRegisteredProviderConfig(model.provider);
  const hasRuntimeApiKey = ctx.modelRegistry.getProviderAuthStatus(model.provider).source === "runtime";

  if (!nativeProvider && !providerConfig && !hasRuntimeApiKey) {
    return {};
  }

  const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false });
  if (nativeProvider) {
    modelRuntime.registerNativeProvider(nativeProvider);
  } else if (providerConfig) {
    modelRuntime.registerProvider(model.provider, providerConfig);
  }
  await modelRuntime.refresh({ allowNetwork: false });

  // --api-key is stored only in the parent runtime.
  if (hasRuntimeApiKey) {
    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
    if (auth.ok && auth.apiKey) {
      await modelRuntime.setRuntimeApiKey(model.provider, auth.apiKey);
    }
  }

  return { modelRuntime };
}

// Providers such as pi-cursor-sdk serve only sessions where their own extension is bound.
const PROVIDER_OWNERSHIP_ERROR = /native session request receipt|provider ownership is unavailable|provider binding is not active/i;

export function explainProviderOwnershipError(message: string): string {
  return PROVIDER_OWNERSHIP_ERROR.test(message)
    ? `${message}\nBTW needs this model's provider extension loaded in its own session. Add it to "providerExtensions" in btw.json (for example {"providerExtensions": ["npm:pi-cursor-sdk"]}), then run /btw:clear.`
    : message;
}

function hasResolvedAuthValues(values?: Record<string, string | null | undefined>): boolean {
  return !!values && Object.values(values).some((value) => typeof value === "string" && value.length > 0);
}

function hasUsableModelAuth(
  ctx: ExtensionCommandContext,
  model: SessionModel,
  auth: Awaited<ReturnType<ExtensionCommandContext["modelRegistry"]["getApiKeyAndHeaders"]>>,
): boolean {
  if (!auth.ok) {
    return false;
  }

  return (
    !!auth.apiKey ||
    hasResolvedAuthValues(auth.headers) ||
    hasResolvedAuthValues(auth.env) ||
    ctx.modelRegistry.hasConfiguredAuth(model)
  );
}

function extractText(parts: AssistantMessage["content"], type: "text" | "thinking"): string {
  const chunks: string[] = [];

  for (const part of parts) {
    if (type === "text" && part.type === "text") {
      chunks.push(part.text);
    } else if (type === "thinking" && part.type === "thinking") {
      chunks.push(part.thinking);
    }
  }

  return chunks.join("\n").trim();
}

function extractAnswer(message: AssistantMessage): string {
  return extractText(message.content, "text") || "(No text response)";
}

function extractThinking(message: AssistantMessage): string {
  return extractText(message.content, "thinking");
}

function parseBtwArgs(args: string): ParsedBtwArgs {
  const save = /(?:^|\s)(?:--save|-s)(?=\s|$)/.test(args);
  const question = args.replace(/(?:^|\s)(?:--save|-s)(?=\s|$)/g, " ").trim();
  return { question, save };
}

function parseBtwModelArgs(args: string):
  | { action: "show" }
  | { action: "clear" }
  | { action: "set"; model: BtwModelRef }
  | { action: "invalid"; message: string } {
  const trimmed = args.trim();
  if (!trimmed) {
    return { action: "show" };
  }

  if (trimmed === "clear") {
    return { action: "clear" };
  }

  const parts = trimmed.split(/\s+/);
  if (parts.length !== 3) {
    return { action: "invalid", message: "Usage: /btw:model <provider> <model> <api> | clear" };
  }

  const [provider, id, api] = parts;
  return { action: "set", model: { provider, id, api } as BtwModelRef };
}

function parseBtwThinkingArgs(args: string):
  | { action: "show" }
  | { action: "clear" }
  | { action: "set"; thinkingLevel: SessionThinkingLevel } {
  const trimmed = args.trim();
  if (!trimmed) {
    return { action: "show" };
  }

  if (trimmed === "clear") {
    return { action: "clear" };
  }

  return { action: "set", thinkingLevel: trimmed as SessionThinkingLevel };
}

function formatModelRef(model: Pick<SessionModel, "provider" | "id" | "api">): string {
  return `${model.provider}/${model.id} (${model.api})`;
}

/**
 * Tool surfaces keyed by BTW mode. Read-only mode exposes only pi's built-in
 * read-only tools so the child session cannot mutate the workspace; every other
 * mode matches pi's default coding-agent toolset (read/bash/edit/write).
 */
const BTW_TOOLS_BY_MODE: Record<BtwThreadMode, readonly string[]> = {
  contextual: ["read", "bash", "edit", "write"],
  tangent: ["read", "bash", "edit", "write"],
  readonly: ["read", "grep", "find", "ls"],
};

function withoutParentToolDeclarations(message: Message): Message {
  if ((message as { role: string }).role !== "system") return message;
  const { toolsAdded: _added, toolsRemoved: _removed, ...rest } = message as Message & {
    toolsAdded?: unknown;
    toolsRemoved?: unknown;
  };
  return rest as Message;
}

function buildBtwSeedState(
  ctx: ExtensionCommandContext,
  thread: BtwDetails[],
  mode: BtwThreadMode,
  sessionModel: SessionModel | null,
): { messages: Message[]; sideThreadStartIndex: number } {
  const messages: Message[] = [];

  if (mode === "contextual" || mode === "readonly") {
    try {
      messages.push(
        ...(buildSessionContext(ctx.sessionManager.getEntries(), ctx.sessionManager.getLeafId()).messages as Message[]).filter(
          (message) => !isVisibleBtwMessage(message),
        ).map(withoutParentToolDeclarations),
      );
    } catch {
      messages.push(
        ...ctx.sessionManager.getEntries().flatMap((entry) => {
          if (!entry || typeof entry !== "object") {
            return [];
          }

          const message = entry as unknown as Partial<Message> & { role?: string; customType?: string; content?: unknown };
          if (typeof message.role !== "string" || !Array.isArray(message.content)) {
            return [];
          }

          return isVisibleBtwMessage({ role: message.role, customType: message.customType })
            ? []
            : [withoutParentToolDeclarations(message as Message)];
        }),
      );
    }

    messages.push({
      role: "user",
      content: [{ type: "text", text: BTW_CONTEXT_BOUNDARY_USER_TEXT }],
      timestamp: Date.now(),
    });
  }

  // Keep inherited main context and the internal boundary out of BTW handoffs.
  const sideThreadStartIndex = messages.length;

  if (thread.length > 0) {
    messages.push(
      {
        role: "user",
        content: [{ type: "text", text: BTW_CONTINUE_THREAD_USER_TEXT }],
        timestamp: Date.now(),
      },
      {
        role: "assistant",
        content: [{ type: "text", text: BTW_CONTINUE_THREAD_ASSISTANT_TEXT }],
        provider: sessionModel?.provider ?? "unknown",
        model: sessionModel?.id ?? "unknown",
        api: sessionModel?.api ?? "openai-responses",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: Date.now(),
      },
    );

    for (const entry of thread) {
      messages.push(
        {
          role: "user",
          content: [{ type: "text", text: entry.question }],
          timestamp: entry.timestamp,
        },
        {
          role: "assistant",
          content: [{ type: "text", text: entry.answer }],
          provider: entry.provider,
          model: entry.model,
          api: entry.api || sessionModel?.api || ctx.model?.api || "openai-responses",
          usage:
            entry.usage ?? {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
          stopReason: "stop",
          timestamp: entry.timestamp,
        },
      );
    }
  }

  return {
    messages,
    sideThreadStartIndex,
  };
}

// The overlay caches rendered transcript lines across frames. The shared
// library mutates entries IN PLACE (upsertText rewrites text on the latest
// entry; finishTurn flips streaming=false across the whole finished turn), so
// identity checks cannot detect changes — the fork-only tracker bumps a
// version for every live event and every replay/failure mutation.
const transcriptMutations = createBtwTranscriptMutationTracker();

function extractMessageText(message: { content?: string | AssistantMessage["content"] | UserMessage["content"] }): string {
  if (typeof message.content === "string") {
    return message.content;
  }
  if (!Array.isArray(message.content)) {
    return "";
  }
  return message.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

function upsertUserMessageEntry(state: BtwTranscriptState, turnId: number, text: string): void {
  if (!text) {
    return;
  }

  const existing = findLatestEntry(state, turnId, "user-message");
  if (existing) {
    existing.text = text;
    transcriptMutations.bump();
    return;
  }

  transcriptMutations.appendEntry(state, { type: "user-message", turnId, text });
}

function applyTranscriptEvent(state: BtwTranscriptState, event: AgentSessionEvent): void {
  // Live ingestion stays in the shared event path (fork-only wrapper) so a
  // turn keeps one assistant segment per real message instead of merging a
  // second message after a tool call into the first one.
  applyBtwTranscriptEvent(state, event, transcriptMutations.bump);
}

function appendPersistedTranscriptTurn(state: BtwTranscriptState, details: BtwDetails): void {
  const turnId = transcriptMutations.ensureTurn(state);
  upsertUserMessageEntry(state, turnId, details.question);
  if (details.thinking) {
    transcriptMutations.upsertText(state, turnId, "thinking", details.thinking, false);
  }
  transcriptMutations.upsertText(state, turnId, "assistant-text", details.answer, false);
  transcriptMutations.finishTurn(state, turnId);
}

function setTranscriptFailure(state: BtwTranscriptState, message: string): void {
  const turnId = state.currentTurnId ?? state.lastTurnId ?? transcriptMutations.ensureTurn(state);
  transcriptMutations.upsertText(state, turnId, "assistant-text", `❌ ${message}`, false);
  if (state.toolComponents instanceof BtwToolComponents) state.toolComponents.finishPending();
  transcriptMutations.finishTurn(state, turnId, "failed");
}

function getCompletedExchangeCount(entries: BtwTranscript): number {
  const completedTurnIds = new Set(
    entries.flatMap((entry) =>
      entry.type === "turn-boundary" &&
      entry.phase === "end" &&
      (entry.outcome === undefined || entry.outcome === "completed")
        ? [entry.turnId]
        : [],
    ),
  );
  return entries.filter(
    (entry) => entry.type === "assistant-text" && !entry.streaming && completedTurnIds.has(entry.turnId),
  ).length;
}

function getLastAssistantMessage(session: AgentSession): AssistantMessage | null {
  for (let i = session.state.messages.length - 1; i >= 0; i--) {
    const message = session.state.messages[i];
    if (message.role === "assistant") {
      return message as AssistantMessage;
    }
  }

  return null;
}

type BtwHandoffExchange = {
  user: string;
  assistant: string;
};

function buildBtwMessageContent(question: string, answer: string): string {
  return `**Question**\n\n${question}\n\n**Answer**\n\n${answer}`;
}

function formatThread(thread: BtwHandoffExchange[]): string {
  return thread.map((entry) => `User: ${entry.user.trim()}\nAssistant: ${entry.assistant.trim()}`).join("\n\n---\n\n");
}

function isThreadContinuationMarker(messages: Message[], index: number): boolean {
  const userMessage = messages[index];
  const assistantMessage = messages[index + 1];
  return (
    userMessage?.role === "user" &&
    extractMessageText(userMessage) === BTW_CONTINUE_THREAD_USER_TEXT &&
    assistantMessage?.role === "assistant" &&
    extractMessageText(assistantMessage) === BTW_CONTINUE_THREAD_ASSISTANT_TEXT
  );
}

function extractBtwHandoffThread(sessionRuntime: BtwSessionRuntime): BtwHandoffExchange[] {
  const handoffMessages = sessionRuntime.session.state.messages.slice(sessionRuntime.sideThreadStartIndex);
  const threadMessages = isThreadContinuationMarker(handoffMessages as Message[], 0) ? handoffMessages.slice(2) : handoffMessages;
  const exchanges: BtwHandoffExchange[] = [];
  let currentUser = "";
  let currentAssistant = "";
  let excludeCurrent = false;

  const pushCurrent = () => {
    if (!excludeCurrent && (currentUser || currentAssistant)) {
      exchanges.push({
        user: currentUser.trim() || "(No user prompt)",
        assistant: currentAssistant.trim() || "(No assistant response)",
      });
    }
    currentUser = "";
    currentAssistant = "";
    excludeCurrent = false;
  };

  for (const message of threadMessages) {
    if (message.role !== "user" && message.role !== "assistant") {
      continue;
    }

    if (message.role === "user") {
      const text = extractMessageText(message).trim();
      if (!text) {
        continue;
      }
      pushCurrent();
      currentUser = text;
      continue;
    }

    if (message.stopReason === "aborted" || message.stopReason === "error") {
      excludeCurrent = true;
      continue;
    }

    const text = extractMessageText(message).trim();
    if (text) {
      currentAssistant = currentAssistant ? `${currentAssistant}\n\n${text}` : text;
    }
  }

  pushCurrent();
  return exchanges;
}

function saveVisibleBtwNote(
  pi: ExtensionAPI,
  details: BtwDetails,
  saveRequested: boolean,
  wasBusy: boolean,
): SaveState {
  if (!saveRequested) {
    return "not-saved";
  }

  const message = {
    customType: BTW_MESSAGE_TYPE,
    content: buildBtwMessageContent(details.question, details.answer),
    display: true,
    details,
  };

  if (wasBusy) {
    pi.sendMessage(message, { deliverAs: "followUp" });
    return "queued";
  }

  pi.sendMessage(message);
  return "saved";
}

function canRenderBtwOverlay(ctx: ExtensionContext | ExtensionCommandContext): boolean {
  return ctx.hasUI && ctx.mode === "tui";
}

function notifyInlineQuestionRequired(
  ctx: ExtensionCommandContext,
  command: "/btw" | "/btw:tangent" | "/btw:new" | "/btw:ask",
): void {
  notify(ctx, `${command} cannot open its composer outside Pi's TUI. Pass the question inline instead.`, "warning");
}

function notify(ctx: ExtensionContext | ExtensionCommandContext, message: string, level: "info" | "warning" | "error"): void {
  if (ctx.hasUI) {
    ctx.ui.notify(message, level);
  }
}

/** Fixed overlay rows outside the transcript viewport (must match render() structure). */
const BTW_OVERLAY_CHROME_LINES = 9;
const BTW_MIN_TRANSCRIPT_ROWS = 1;
const BTW_FRAME_ROWS = BTW_OVERLAY_CHROME_LINES + BTW_MIN_TRANSCRIPT_ROWS;
/** Pi's top margin above an overlay, and the rows `full` height leaves free. */
const BTW_TOP_MARGIN_ROWS = 1;
/**
 * Height presets: `percent` of the terminal, no shorter than `floor`, no taller than `max`
 * when set, keeping `reservedRows` free for the main session (the top margin included).
 */
const BTW_HEIGHT_PRESETS: Record<
  BtwOverlayLayoutMode,
  { percent: number; floor: number; max?: number; reservedRows: number }
> = {
  // The second reserved row keeps one row of the main session visible under the dialog.
  // 32 rows is the old cap, kept so the default window height does not change on tall terminals.
  window: { percent: 78, floor: 18, max: 32, reservedRows: BTW_TOP_MARGIN_ROWS + 1 },
  // 100% of the terminal always exceeds the ceiling (rows - top margin), so on terminals that
  // can hold the frame `percent` and `floor` never bind: `full` is simply the ceiling. Below
  // that, `floor` keeps the dialog at the frame minimum.
  full: { percent: 100, floor: BTW_FRAME_ROWS, reservedRows: BTW_TOP_MARGIN_ROWS },
};

/** Rows a dialog of `dialogHeight` can give the completion menu while keeping a transcript row. */
function getBtwMenuRowBudget(dialogHeight: number): number {
  return Math.max(0, dialogHeight - BTW_OVERLAY_CHROME_LINES - BTW_MIN_TRANSCRIPT_ROWS);
}

/** Rows the dialog occupies for `mode`; below BTW_FRAME_ROWS the terminal cannot hold the frame. */
export function getBtwDialogRows(mode: BtwOverlayLayoutMode, terminalRows?: number): number {
  const rows = typeof terminalRows === "number" && Number.isFinite(terminalRows) && terminalRows > 0
    ? Math.floor(terminalRows) : 30;
  const preset = BTW_HEIGHT_PRESETS[mode];
  const ceiling = Math.max(BTW_FRAME_ROWS, rows - preset.reservedRows);
  const limit = preset.max === undefined ? ceiling : Math.min(ceiling, preset.max);
  const requested = Math.floor((rows * preset.percent) / 100);
  return Math.min(limit, Math.max(Math.min(preset.floor, limit), requested));
}


function getOverlayTitle(mode: BtwThreadMode): string {
  if (mode === "tangent") {
    return "BTW tangent";
  }
  if (mode === "readonly") {
    return "BTW ask · read-only";
  }
  return "BTW";
}

export class BtwOverlayComponent implements Component, Focusable {
  private readonly input: Input;
  private readonly handleRawInput: (data: string) => void;
  private readonly statusText: Text;
  private readonly modeText: Text;
  private readonly summaryText: Text;
  private readonly hintsText: Text;
  private readonly readTranscriptEntries: () => BtwTranscript;
  private readonly getTranscriptVersion: () => number;
  private readonly readToolComponents: () => ToolComponentLookup;
  private readonly getStatus: () => string | null;
  private readonly getMode: () => BtwThreadMode;
  private readonly getWidthMode: () => BtwOverlayLayoutMode;
  private readonly getHeightMode: () => BtwOverlayLayoutMode;
  private readonly getWorkspaceLabel: () => string;
  private readonly onSubmitCallback: (value: string) => void;
  private readonly onDismissCallback: () => void;
  private readonly onUnfocusCallback: () => void;
  private readonly onToggleWidthCallback: () => void;
  private readonly getThinkingShortcuts: () => readonly KeyId[];
  private readonly onToggleHeightCallback: () => void;
  private readonly tui: TUI;
  private readonly theme: ExtensionContext["ui"]["theme"];
  private transcriptScrollOffset = 0;
  private transcriptViewportHeight = 8;
  private followTranscript = true;
  private transcriptRenderCache: {
    version: number;
    width: number;
    lines: string[];
    displayRevision: number;
  } | null = null;
  private transcriptDisplay: BtwTranscriptDisplay;
  private ownsTranscriptDisplay: boolean;
  private ownsMouseReporting = false;
  private _focused = false;
  private modeTextValue = "";
  private summaryTextValue = "";
  private statusTextValue = "";
  private hintsTextValue = "";
  private readonly keybindings: KeybindingsManager;
  /** Resolved once: the tool cut marker names it, and bindings cannot change while open. */
  private readonly toolExpandKeys: readonly KeyId[];
  private completionQuery = "";
  private completionDismissedFor: string | null = null;
  private completionItems: typeof BTW_COMMANDS[number][] = [];
  private completionIndex = 0;

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.input.focused = value;
  }

  constructor(
    tui: TUI,
    theme: ExtensionContext["ui"]["theme"],
    keybindings: KeybindingsManager,
    readTranscriptEntries: () => BtwTranscript,
    getTranscriptVersion: () => number,
    readToolComponents: () => ToolComponentLookup,
    getStatus: () => string | null,
    getMode: () => BtwThreadMode,
    getWidthMode: () => BtwOverlayLayoutMode,
    onSubmit: (value: string) => void,
    onDismiss: () => void,
    onUnfocus: () => void,
    onToggleWidth: () => void,
    getWorkspaceLabel: () => string = () => "local",
    resolveToolDefinition?: (toolName: string) => ToolDefinition | undefined,
    getThinkingShortcuts?: () => readonly KeyId[],
    transcriptDisplay?: BtwTranscriptDisplay,
    hideThinkingBlock = false,
    getHeightMode: () => BtwOverlayLayoutMode = () => "window",
    onToggleHeight: () => void = () => {},
  ) {
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.readTranscriptEntries = readTranscriptEntries;
    this.getTranscriptVersion = getTranscriptVersion;
    this.readToolComponents = readToolComponents;
    this.getStatus = getStatus;
    this.getMode = getMode;
    this.getWidthMode = getWidthMode;
    this.getHeightMode = getHeightMode;
    this.getWorkspaceLabel = getWorkspaceLabel;
    this.onSubmitCallback = onSubmit;
    this.onDismissCallback = onDismiss;
    this.onUnfocusCallback = onUnfocus;
    this.onToggleWidthCallback = onToggleWidth;
    const thinkingKeys = keybindings.getKeys?.("app.thinking.toggle");
    const toolKeys = keybindings.getKeys?.("app.tools.expand");
    this.toolExpandKeys = toolKeys && (toolKeys.length || keybindings.getDefinition?.("app.tools.expand")) ? toolKeys : [Key.ctrl("o")];
    const registry = readToolComponents();
    if (registry instanceof BtwToolComponents) {
      registry.plainStyle.key = this.toolExpandKeys[0];
      registry.plainStyle.theme = theme;
    }
    this.getThinkingShortcuts = getThinkingShortcuts ?? (() => resolveBtwShortcutList(
      process.env[BTW_THINKING_KEYS_ENV], thinkingKeys && (thinkingKeys.length || keybindings.getDefinition?.("app.thinking.toggle")) ? thinkingKeys : BTW_THINKING_SHORTCUTS,
    ));

    if (transcriptDisplay) {
      // Thread-owned display: closing this window only detaches the TUI, so
      // message/tool components and their expansion choices survive reopen.
      this.transcriptDisplay = transcriptDisplay;
      this.ownsTranscriptDisplay = false;
      this.transcriptDisplay.setTheme(theme);
      this.transcriptDisplay.attachTui(tui);
    } else {
      this.transcriptDisplay = new BtwTranscriptDisplay({
        theme,
        hideThinkingBlock,
        // Re-read the registry on every lookup so a replaced transcript state
        // is visible to the same overlay.
        toolComponents: { get: (toolCallId) => this.readToolComponents().get(toolCallId) },
        resolveToolDefinition,
        emptyText: "No BTW thread yet. Ask a side question to start one.",
        assistantLabel: "Assistant",
        tui,
      });
      this.ownsTranscriptDisplay = true;
    }

    this.modeText = new Text("", 1, 0);
    this.summaryText = new Text("", 1, 0);
    this.statusText = new Text("", 1, 0);
    this.onToggleHeightCallback = onToggleHeight;

    this.input = new Input();
    this.input.onSubmit = (value) => {
      this.followTranscript = true;
      this.onSubmitCallback(value);
    };
    this.input.onEscape = () => {
      this.onDismissCallback();
    };

    this.hintsText = new Text("", 1, 0);

    // Enable SGR mouse reporting so wheel/touchpad events reach handleInput().
    // In fullscreen (alt-screen) mode pi-tui owns these terminal modes itself
    // (entered once on start, never re-asserted) and already forwards wheel
    // events to a focused overlay. Touching them here would conflict: on
    // dispose() we would write ?1000l ?1006l and permanently disable the very
    // modes pi-tui relies on to scroll the message view, breaking scrolling
    // for the rest of the session. Only opt in to mouse reporting in regular
    // (inline) mode where pi-tui does not manage it.
    //
    // `tui.mode` ("regular" | "fullscreen") was added in a later pi-tui than
    // the catalog-pinned peer; read it defensively so this compiles across
    // versions and treats an absent/unknown mode as regular (no conflict).
    const tuiMode = (this.tui as { mode?: "regular" | "fullscreen" }).mode;
    this.ownsMouseReporting = tuiMode !== "fullscreen";
    if (this.ownsMouseReporting) {
      this.tui.terminal?.write?.("\x1b[?1000h\x1b[?1006h");
    }

    const originalHandleInput = this.input.handleInput.bind(this.input);
    this.handleRawInput = originalHandleInput;
    this.input.handleInput = (data: string) => {
      if (keybindings.matches(data, "app.clear")) {
        if (this.input.getValue().length > 0) {
          this.setDraft("");
          return;
        }

        this.onDismissCallback();
        return;
      }

      if (this.handleCompletionInput(data)) return;

      if (keybindings.matches(data, "tui.select.cancel")) {
        this.onDismissCallback();
        return;
      }
      originalHandleInput(data);
      this.updateCompletions();
      this.tui.requestRender();
    };

    this.refresh();
  }

  private updateCompletions(): void {
    const value = this.input.getValue();
    if (value !== this.completionQuery) {
      this.completionQuery = value;
      this.completionIndex = 0;
      this.completionDismissedFor = null;
    }
    this.completionItems = /^\/[^\s]*$/.test(value) && value !== this.completionDismissedFor
      ? BTW_COMMANDS.filter((command) => `/${command.name}`.startsWith(value)) : [];
  }

  private handleCompletionInput(data: string): boolean {
    this.updateCompletions();
    // Gate on the matches, not the menu rows: a dialog too short to paint the menu still completes.
    if (!this.completionItems.length || this.keybindings.matches(data, "app.clear")) return false;
    if (matchesKey(data, Key.up) || matchesKey(data, Key.down)) {
      // With no visible menu row, arrows scroll the transcript instead of steering an unseen
      // highlight that Tab/Enter would still complete.
      if (getBtwMenuRowBudget(this.getDialogHeight()) === 0) return false;
      const delta = matchesKey(data, Key.up) ? -1 : 1;
      this.completionIndex = (this.completionIndex + delta + this.completionItems.length) % this.completionItems.length;
    } else if (matchesKey(data, Key.tab) || (matchesKey(data, Key.enter)
      && !BTW_COMMANDS.some((command) => `/${command.name}` === this.input.getValue()))) {
      this.setDraft(`/${this.completionItems[this.completionIndex].name} `);
    } else if (this.keybindings.matches(data, "tui.select.cancel")) {
      this.completionDismissedFor = this.input.getValue();
      this.completionItems = [];
    } else {
      return false;
    }
    this.tui.requestRender();
    return true;
  }

  /** Visible menu rows for the remaining budget; empty when no row fits or nothing matches. */
  private completionMenuRows(menuBudget: number): string[] {
    this.updateCompletions();
    const count = Math.min(5, menuBudget, this.completionItems.length);
    if (count === 0) {
      return [];
    }
    const start = Math.min(
      Math.max(0, this.completionIndex - (count - 1)),
      Math.max(0, this.completionItems.length - count),
    );
    return this.completionItems.slice(start, start + count).map((command, index) => {
      const selected = start + index === this.completionIndex;
      return this.theme.fg(selected ? "accent" : "dim",
        `${selected ? "→" : " "} /${command.name}  ${command.description}`);
    });
  }

  private get borderless(): boolean {
    // Full-width mode drops the vertical bars and corner glyphs so a terminal
    // Shift+drag selection captures only the dialog's own text — with side
    // borders, the leftmost/rightmost columns would land inside the drag.
    return this.getWidthMode() === "full";
  }

  private frameLine(content: string, innerWidth: number): string {
    const truncated = truncateToWidth(content, innerWidth, "");
    const padding = Math.max(0, innerWidth - visibleWidth(truncated));
    if (this.borderless) {
      return `${truncated}${" ".repeat(padding)}`;
    }
    return `${this.theme.fg("border", "│")}${truncated}${" ".repeat(padding)}${this.theme.fg("border", "│")}`;
  }

  private ruleLine(innerWidth: number): string {
    if (this.borderless) {
      return this.theme.fg("border", "─".repeat(innerWidth));
    }
    return this.theme.fg("border", `├${"─".repeat(innerWidth)}┤`);
  }

  private borderLine(innerWidth: number, edge: "top" | "bottom"): string {
    if (this.borderless) {
      return this.theme.fg("border", "─".repeat(innerWidth));
    }
    const left = edge === "top" ? "┌" : "└";
    const right = edge === "top" ? "┐" : "┘";
    return this.theme.fg("border", `${left}${"─".repeat(innerWidth)}${right}`);
  }

  private getDialogHeight(): number {
    // Pi slices the render to a maxHeight it resolves from the same terminal, so read its rows.
    return getBtwDialogRows(this.getHeightMode(), this.tui.terminal?.rows ?? process.stdout.rows);
  }

  private scrollTranscript(delta: number): void {
    if (delta < 0) {
      this.followTranscript = false;
    }
    this.transcriptScrollOffset = Math.max(0, this.transcriptScrollOffset + delta);
    this.tui.requestRender();
  }

  /**
   * Replaces the thread-owned display after a thread reset/session switch
   * without closing the overlay. The old display is disposed (or detached if
   * it was a test-local instance); the new one attaches to the same TUI.
   */
  setTranscriptDisplay(display: BtwTranscriptDisplay): void {
    if (this.transcriptDisplay === display) return;
    if (this.ownsTranscriptDisplay) {
      this.transcriptDisplay.dispose();
    } else {
      this.transcriptDisplay.detachTui();
    }
    this.transcriptDisplay = display;
    this.ownsTranscriptDisplay = false;
    this.transcriptDisplay.setTheme(this.theme);
    this.transcriptDisplay.attachTui(this.tui);
    this.transcriptRenderCache = null;
    this.transcriptScrollOffset = 0;
    this.followTranscript = true;
    this.tui.requestRender();
  }

  invalidate(): void {
    this.input.invalidate();
    this.transcriptDisplay.invalidate();
  }

  dispose(): void {
    if (this.ownsTranscriptDisplay) {
      this.transcriptDisplay.dispose();
    } else {
      this.transcriptDisplay.detachTui();
    }
    // Only undo the modes we actually enabled. In fullscreen mode pi-tui owns
    // mouse reporting; writing the disable sequence here would break message
    // scrolling until the TUI is restarted.
    if (this.ownsMouseReporting) {
      this.tui.terminal?.write?.("\x1b[?1000l\x1b[?1006l");
    }
  }

  private getMouseScrollDelta(data: string): number | null {
    const match = data.match(/^\x1b\[<(\d+);\d+;\d+[Mm]$/);
    if (!match) {
      return null;
    }

    const button = Number(match[1]);
    if ((button & 64) !== 64) {
      return null;
    }

    return (button & 1) === 0 ? -3 : 3;
  }

  /**
   * Routes overlay-local mouse events to the presenter. Presses inside the
   * transcript are consumed so Pi synthesizes a click; wheel events scroll the
   * BTW transcript only while the overlay owns focus. Footer/input rows and
   * scrolled-out transcript lines are never mapped to a message component.
   */
  handleMouse(
    event: TuiMouseEvent,
  ): (TuiMouseEventResult & { target?: { component: BtwOverlayComponent; originX: number; originY: number; width: number; height: number } }) | undefined {
    if (event.type === "wheel") {
      if (!this.focused) return undefined;
      const delta = event.wheelDelta ?? 0;
      if (delta) this.scrollTranscript(delta);
      return {
        handled: true,
        target: {
          component: this,
          originX: event.screenX - event.x,
          originY: event.screenY - event.y,
          width: event.width,
          height: event.height,
        },
      };
    }

    if (event.type !== "press" && event.type !== "click") return undefined;
    if (event.type === "click" && (event.clickCount ?? 1) !== 1) return undefined;
    // Leave Shift+drag to the host's text selection path.
    if (event.shift) return undefined;

    if (!this.focused) {
      // The first press focuses the overlay; TUI then routes the click here.
      return event.type === "press" ? { handled: true, focus: true } : undefined;
    }

    // A provider/component repaint may have changed row heights since the last
    // draw. Refresh the display revision before trusting the cached layout.
    const displayRevision = this.transcriptDisplay.refresh();
    if (!this.transcriptRenderCache || this.transcriptRenderCache.displayRevision !== displayRevision) {
      this.transcriptRenderCache = null;
      return undefined;
    }

    const mapped = this.mapTranscriptMouse(event);
    if (!mapped) return undefined;
    if (event.type === "press") return { handled: true };

    if (this.transcriptDisplay.handleMouse(mapped)) {
      this.invalidateTranscriptRenderCache();
    } else return undefined;
    return { handled: true };
  }

  private invalidateTranscriptRenderCache(): void {
    this.transcriptRenderCache = null;
    this.tui.requestRender();
  }

  private mapTranscriptMouse(event: TuiMouseEvent): TuiMouseEvent | undefined {
    const cached = this.transcriptRenderCache;
    const dialogWidth = Math.max(24, event.width);
    const innerWidth = Math.max(22, dialogWidth - 2);
    if (!cached || cached.width !== innerWidth) return undefined;
    return mapBtwOverlayTranscriptMouse(event, {
      transcriptTop: BTW_OVERLAY_TRANSCRIPT_TOP,
      transcriptHeight: this.transcriptViewportHeight,
      scrollOffset: this.transcriptScrollOffset,
      contentLeft: this.borderless ? 0 : 1,
      contentWidth: innerWidth,
      lineCount: cached.lines.length,
    });
  }

  handleInput(data: string): void {
    if (matchesBtwShortcut(data, "focus")) {
      this.onUnfocusCallback();
      return;
    }

    if (matchesBtwShortcut(data, "width")) {
      this.onToggleWidthCallback();
      return;
    }

    if (matchesBtwShortcut(data, "height")) {
      this.onToggleHeightCallback();
      return;
    }

    if (this.getThinkingShortcuts().some((shortcut) => matchesKey(data, shortcut))) {
      this.transcriptDisplay.toggleThinkingVisibility();
      this.invalidateTranscriptRenderCache();
      return;
    }

    if (this.toolExpandKeys.some((key) => matchesKey(data, key))) {
      const tools = this.readToolComponents();
      if (tools instanceof BtwToolComponents) tools.toggleExpanded();
      this.invalidateTranscriptRenderCache();
      return;
    }

    const mouseScrollDelta = this.getMouseScrollDelta(data);
    if (mouseScrollDelta !== null) {
      this.scrollTranscript(mouseScrollDelta);
      return;
    }

    // Regular mode has no normalized click route. Consume non-wheel SGR
    // reports instead of letting them reach the composer as text.
    if (isBtwSgrMouseSequence(data)) return;

    if (this.handleCompletionInput(data)) return;

    if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.up)) {
      const step = matchesKey(data, Key.pageUp) ? Math.max(1, this.transcriptViewportHeight - 1) : 1;
      this.scrollTranscript(-step);
      return;
    }

    if (matchesKey(data, Key.pageDown) || matchesKey(data, Key.down)) {
      const step = matchesKey(data, Key.pageDown) ? Math.max(1, this.transcriptViewportHeight - 1) : 1;
      this.scrollTranscript(step);
      return;
    }

    this.input.handleInput(data);
  }

  private inputFrameLine(dialogWidth: number): string {
    const borderColumns = this.borderless ? 0 : 2;
    const targetWidth = Math.max(1, dialogWidth - borderColumns);
    // Preserve Input's focused CURSOR_MARKER so Pi can position the real
    // terminal cursor (and IME candidates) at the BTW composer. Pi's width
    // helpers treat the marker as zero-width, including inside the frame.
    const renderedInputLine = this.input.render(targetWidth)[0] ?? "";
    const inputLine = truncateToWidth(renderedInputLine, targetWidth, "");
    const padding = Math.max(0, targetWidth - visibleWidth(inputLine));
    if (this.borderless) {
      return `${inputLine}${" ".repeat(padding)}`;
    }
    return `${this.theme.fg("border", "│")}${inputLine}${" ".repeat(padding)}${this.theme.fg("border", "│")}`;
  }

  private fitRenderedLine(line: string, width: number): string {
    return visibleWidth(line) > width ? truncateToWidth(line, width, "") : line;
  }

  render(width: number): string[] {
    const dialogWidth = Math.max(24, width);
    const innerWidth = Math.max(22, dialogWidth - 2);
    // Rebuild the transcript blocks only when the transcript changed (version
    // bumped by any state mutation) or the width moved: user/assistant messages
    // go through the main-window components (markdown-aware), tool blocks stay
    // textual. The presenter already lays every line out to innerWidth, so use
    // its lines verbatim: re-wrapping here would split native tool diffs,
    // borders, and tables and break their geometry. `frameLine` only clips an
    // overlong line to the overlay width; it never creates a second line.
    // Without the cache every streaming frame would re-run the full markdown
    // render for the whole transcript.
    const transcriptVersion = this.getTranscriptVersion();
    const displayRevision = this.transcriptDisplay.refresh();
    const cached = this.transcriptRenderCache;
    let transcriptLines: string[];
    if (
      cached &&
      cached.version === transcriptVersion &&
      cached.width === innerWidth &&
      cached.displayRevision === displayRevision
    ) {
      transcriptLines = cached.lines;
    } else {
      const frame = this.transcriptDisplay.renderFrame(
        this.readTranscriptEntries(),
        innerWidth,
      );
      transcriptLines = frame.lines;
      this.transcriptRenderCache = {
        version: transcriptVersion,
        width: innerWidth,
        lines: transcriptLines,
        displayRevision: frame.revision,
      };
    }
    const dialogHeight = this.getDialogHeight();
    const menuRows = this.completionMenuRows(getBtwMenuRowBudget(dialogHeight));
    // The menu budget already leaves a transcript row; the clamp is an invariant fallback,
    // not the normal path.
    const transcriptHeight = Math.max(
      BTW_MIN_TRANSCRIPT_ROWS,
      dialogHeight - BTW_OVERLAY_CHROME_LINES - menuRows.length,
    );
    this.transcriptViewportHeight = transcriptHeight;

    const maxScroll = Math.max(0, transcriptLines.length - transcriptHeight);
    if (this.followTranscript) {
      this.transcriptScrollOffset = maxScroll;
    } else {
      this.transcriptScrollOffset = Math.max(0, Math.min(this.transcriptScrollOffset, maxScroll));
      if (this.transcriptScrollOffset >= maxScroll) {
        this.followTranscript = true;
      }
    }

    const visibleTranscript = transcriptLines.slice(
      this.transcriptScrollOffset,
      this.transcriptScrollOffset + transcriptHeight,
    );
    const transcriptPadCount = Math.max(0, transcriptHeight - visibleTranscript.length);
    const hiddenAbove = this.transcriptScrollOffset;
    const hiddenBelow = Math.max(0, maxScroll - this.transcriptScrollOffset);
    const summary =
      hiddenAbove || hiddenBelow
        ? `${this.summaryTextValue.trim()} · ↑${hiddenAbove} ↓${hiddenBelow}`
        : this.summaryTextValue.trim();

    const lines = [this.borderLine(innerWidth, "top")];

    lines.push(this.frameLine(this.theme.fg("accent", this.theme.bold(this.modeTextValue.trim())), innerWidth));
    lines.push(this.frameLine(this.theme.fg("dim", summary), innerWidth));
    lines.push(this.ruleLine(innerWidth));

    for (const line of visibleTranscript) {
      lines.push(this.frameLine(line, innerWidth));
    }
    for (let i = 0; i < transcriptPadCount; i++) {
      lines.push(this.frameLine("", innerWidth));
    }

    lines.push(this.ruleLine(innerWidth));
    lines.push(this.frameLine(this.theme.fg("warning", this.statusTextValue.trim()), innerWidth));
    for (const row of menuRows) lines.push(this.frameLine(row, innerWidth));
    lines.push(this.inputFrameLine(dialogWidth));
    lines.push(this.frameLine(this.theme.fg("dim", this.hintsTextValue.trim()), innerWidth));
    lines.push(this.borderLine(innerWidth, "bottom"));

    return lines.map((line) => this.fitRenderedLine(line, width));
  }

  setDraft(value: string): void {
    // Input.setValue preserves the cursor. Paste into an empty input so a
    // completed command leaves the cursor after its trailing space.
    this.input.setValue("");
    if (value) this.handleRawInput(`\x1b[200~${value}\x1b[201~`);
    this.updateCompletions();
    this.tui.requestRender();
  }

  getDraft(): string {
    return this.input.getValue();
  }

  getTranscriptEntries(): BtwTranscript {
    return this.readTranscriptEntries().map((entry) => ({ ...entry }));
  }

  refresh(): void {
    this.modeTextValue = `${getOverlayTitle(this.getMode())} · ${this.getWorkspaceLabel()} · hidden thread preserved`;
    this.modeText.setText(this.modeTextValue);
    const entries = this.readTranscriptEntries();
    const exchanges = getCompletedExchangeCount(entries);
    const active = hasStreamingTranscriptEntry(entries) ? " · streaming" : " · idle";
    this.summaryTextValue = `${exchanges} exchange${exchanges === 1 ? "" : "s"}${active}`;

    this.summaryText.setText(this.summaryTextValue);
    const status = this.getStatus() ?? "Ready. Enter submits; Escape dismisses without clearing.";
    this.statusTextValue = status;
    this.statusText.setText(this.statusTextValue);
    this.hintsTextValue = buildBtwShortcutHint(BTW_SHORTCUT_BINDINGS);
    this.hintsText.setText(this.hintsTextValue);
    this.tui.requestRender();
  }
}

/**
 * Whether the main thread hides thinking blocks.
 *
 * `ExtensionAPI.getSettings` and `Settings.hideThinkingBlock` only exist from pi
 * 0.99.0, while this package supports pi >= 0.85.1, where neither is declared nor
 * present - a direct call is a typecheck error at the minimum supported version
 * and a TypeError at runtime. Read it structurally, and treat settings this Pi
 * cannot give us as "not hidden": thinking stays visible, which is what the
 * overlay did before it followed the main thread's setting.
 */
function readMainHideThinkingBlock(pi: ExtensionAPI): boolean {
  const settings = pi as { getSettings?: () => { hideThinkingBlock?: boolean } };
  if (typeof settings.getSettings !== "function") {
    return false;
  }
  return settings.getSettings().hideThinkingBlock === true;
}

export default function (pi: ExtensionAPI) {
  let pendingThread: BtwDetails[] = [];
  let pendingMode: BtwThreadMode = "contextual";
  let btwModelOverride: SessionModel | null = null;
  let btwThinkingOverride: SessionThinkingLevel | null = null;
  let overlayStatus: string | null = null;
  let overlayDraft = "";
  let overlayWidthMode: BtwOverlayLayoutMode = "window";
  let overlayHeightMode: BtwOverlayLayoutMode = "window";
  let overlayRuntime: OverlayRuntime | null = null;
  let lastUiContext: ExtensionContext | ExtensionCommandContext | null = null;
  let activeBtwSession: BtwSessionRuntime | null = null;
  // Retain the current thread's workspace mode across close/dispose. The live
  // session is intentionally null while a failed/closed SSH thread is still on
  // screen; deriving local preview permission from that absence would let a
  // provider rebuild read local files for remote tool output.
  let btwWorkspaceIsLocal = true;
  const btwToolDisplay = new BtwToolDisplayAdapter({
    getChildToolDefinition: (toolName) => activeBtwSession?.session.getToolDefinition?.(toolName),
    // Public host seam: the child session's own renderer resolvers in load
    // order. The base is the child's registered definition, so a resolver that
    // wraps next() sees the child's renderers — never the parent session's —
    // and an ordinary built-in definition still resolves to no renderer, which
    // keeps the display provider in charge for that phase.
    getChildToolRenderers: (toolName, childDefinition) => {
      const session = activeBtwSession?.session;
      const runner = session?.extensionRunner;
      const resolveToolRenderers = runner?.resolveToolRenderers;
      if (typeof resolveToolRenderers !== "function") return undefined;
      return resolveToolRenderers.call(runner, toolName, () => childDefinition);
    },
    isLocalWorkspace: () => btwWorkspaceIsLocal,
    getDisplayApi: () => readBtwToolDisplayApi(),
    onDiagnostic: (diagnostic) => {
      const ctx = lastUiContext;
      if (ctx?.hasUI) {
        // Defer: the diagnostic can be raised while the overlay is rendering.
        queueMicrotask(() => notify(ctx, diagnostic.message, "warning"));
      }
    },
  });
  let btwToolComponents: BtwToolComponents | null = null;
  let transcriptDisplay: BtwTranscriptDisplay | null = null;

  // Entry/state construction is delegated to the shared library so replayed
  // records and live events share one ingestion path and component registry.
  function createEmptyTranscriptState(
    resolveToolDefinition?: (toolName: string) => ToolDefinition | undefined,
    cwd?: string,
  ): BtwTranscriptState {
    const options = {
      ...(resolveToolDefinition ? { resolveToolDefinition } : {}),
      ...(cwd ? { cwd } : {}),
    };
    const state = createTranscriptState(options);
    // Default-collapsed tool output, matching Pi's main transcript behavior.
    // The fork-only registry keeps slots stable across provider revisions.
    btwToolComponents = new BtwToolComponents(options);
    state.toolComponents = btwToolComponents;
    return state;
  }
  let transcriptState = createEmptyTranscriptState(btwToolDisplay.resolveToolDefinition);
  let btwLifecycleGeneration = 0;
  let btwSubmissionQueue = Promise.resolve();
  // Idle getSystemPrompt() lacks sections extensions add per turn; reuse the prompt the main model last saw.
  let lastTurnSystemPrompt: string | undefined;
  const parentSystemPrompt = (ctx: ExtensionCommandContext) => lastTurnSystemPrompt ?? ctx.getSystemPrompt();
  let btwSessionCreationQueue = Promise.resolve();

  function invalidateBtwLifecycle(): void {
    btwLifecycleGeneration += 1;
  }

  function syncUi(ctx?: ExtensionContext | ExtensionCommandContext): void {
    const activeCtx = ctx ?? lastUiContext;
    if (activeCtx?.hasUI) {
      activeCtx.ui.setWidget("btw", undefined);
      overlayRuntime?.refresh?.();
    }
  }

  function disposeBtwTranscriptDisplay(): void {
    transcriptDisplay?.dispose();
    transcriptDisplay = null;
    btwToolComponents?.dispose();
    btwToolComponents = null;
  }

  function ensureBtwTranscriptDisplay(
    theme: ExtensionContext["ui"]["theme"],
    tui: TUI,
  ): BtwTranscriptDisplay {
    if (!transcriptDisplay) {
      transcriptDisplay = new BtwTranscriptDisplay({
        theme,
        hideThinkingBlock: readMainHideThinkingBlock(pi),
        toolComponents: transcriptState.toolComponents,
        resolveToolDefinition: (toolName) => btwToolDisplay.resolveToolDefinition(toolName),
        emptyText: "No BTW thread yet. Ask a side question to start one.",
        assistantLabel: "Assistant",
        tui,
        getDisplayProvider: () => btwToolDisplay.displayProvider,
        rebuildToolComponents: () => btwToolComponents?.rebuild(),
      });
      btwToolComponents?.setRequestRender(() => transcriptDisplay?.requestRender());
    } else {
      transcriptDisplay.setTheme(theme);
      transcriptDisplay.attachTui(tui);
    }
    btwToolComponents?.attachTui(tui);
    return transcriptDisplay;
  }

  function setOverlayStatus(status: string | null, ctx?: ExtensionContext | ExtensionCommandContext): void {
    overlayStatus = status;
    syncUi(ctx);
  }

  function setOverlayDraft(value: string): void {
    overlayDraft = value;
    overlayRuntime?.setDraft?.(value);
  }

  function dismissOverlay(): void {
    overlayRuntime?.close?.();
    overlayRuntime = null;
  }

  function toggleOverlayFocus(): void {
    const handle = overlayRuntime?.handle;
    if (!handle) {
      return;
    }

    handle.setHidden(false);
    if (handle.isFocused()) {
      handle.unfocus();
    } else {
      handle.focus();
    }
    overlayRuntime?.refresh?.();
  }

  function focusOverlay(): void {
    const handle = overlayRuntime?.handle;
    if (!handle) {
      return;
    }

    handle.setHidden(false);
    handle.focus();
    overlayRuntime?.refresh?.();
  }

  function getOverlayOptions(): OverlayOptions {
    const base: OverlayOptions = {
      minWidth: 72,
      // Ceiling only: getBtwDialogRows keeps the dialog under it, so a shrink does not slice the
      // bottom rule on any terminal tall enough for the frame (11+ rows); shorter ones still clip.
      maxHeight: "100%",
      anchor: "top-center",
      nonCapturing: true,
    };
    const margin = { top: BTW_TOP_MARGIN_ROWS };
    if (overlayWidthMode === "full") {
      // Edge-to-edge so a Shift+drag selection captures only the dialog's own text.
      return { ...base, width: "100%", margin };
    }
    return { ...base, width: "78%", margin: { ...margin, left: 2, right: 2 } };
  }

  /** ` <key> <text>` for a toggle status line; blank when that toggle has no key left. */
  function shortcutHint(action: BtwShortcutAction, text: string): string {
    const hint = getBtwShortcutToggleHint(action, text, BTW_SHORTCUT_BINDINGS);
    return hint ? ` ${hint}` : "";
  }

  async function toggleOverlayWidth(ctx: ExtensionContext | ExtensionCommandContext): Promise<void> {
    overlayWidthMode = nextBtwPreset(BTW_LAYOUT_MODE_CYCLE, overlayWidthMode);

    // overlayOptions is resolved once at showOverlay time, so a width change
    // requires tearing down and re-opening the overlay. The close path persists
    // the draft into overlayDraft, and ensureOverlay restores it on reopen.
    const wasFocused = overlayRuntime?.handle?.isFocused() ?? true;
    dismissOverlay();
    await ensureOverlay(ctx);
    if (!wasFocused) {
      overlayRuntime?.handle?.unfocus();
      overlayRuntime?.refresh?.();
    }
    // Blank when the width toggle has no key left: never name a key that cannot fire.
    const restoreHint = shortcutHint("width", "to restore the window.");
    const expandHint = shortcutHint("width", "switches to full-width for clean copy selection.");
    setOverlayStatus(
      overlayWidthMode === "full"
        ? `Full-width mode. Shift+drag now selects only the dialog.${restoreHint}`
        : `Window mode.${expandHint}`,
      ctx,
    );
  }

  function toggleOverlayHeight(ctx: ExtensionContext | ExtensionCommandContext): void {
    overlayHeightMode = nextBtwPreset(BTW_LAYOUT_MODE_CYCLE, overlayHeightMode);
    setOverlayStatus(
      overlayHeightMode === "full"
        ? `Full height.${shortcutHint("height", "to restore the window height.")}`
        : `Window height.${shortcutHint("height", "expands to the full height.")}`,
      ctx,
    );
  }

  function removeBtwSessionSubscription(sessionRuntime: BtwSessionRuntime, unsubscribe: () => void): void {
    if (!sessionRuntime.subscriptions.delete(unsubscribe)) {
      return;
    }

    try {
      unsubscribe();
    } catch {
      // Ignore unsubscribe errors during BTW session replacement/shutdown.
    }
  }

  function clearBtwSessionSubscriptions(sessionRuntime: BtwSessionRuntime): void {
    for (const unsubscribe of [...sessionRuntime.subscriptions]) {
      removeBtwSessionSubscription(sessionRuntime, unsubscribe);
    }
  }

  function handleBtwSessionEvent(
    sessionRuntime: BtwSessionRuntime,
    event: AgentSessionEvent,
    ctx?: ExtensionContext | ExtensionCommandContext,
  ): void {
    // Automatic compaction rewrites the child's messages too, so handoff falls back to the
    // recorded exchanges. This handler only runs while the session subscription exists, which
    // is the TUI overlay lifecycle, so non-TUI hosts never observe the flag.
    if (event.type === "compaction_end" && event.result && !event.aborted) {
      sessionRuntime.compacted = true;
    }

    if (activeBtwSession?.session !== sessionRuntime.session || !overlayRuntime) {
      return;
    }

    applyTranscriptEvent(transcriptState, event);

    // The only event a streaming tool sends before it ends.
    if (event.type === "tool_execution_update") {
      syncUi(ctx);
      return;
    }

    if (event.type === "tool_execution_start") {
      setOverlayStatus(`⏳ running tool: ${event.toolName}`, ctx);
      return;
    }

    if (event.type === "tool_execution_end") {
      setOverlayStatus(sessionRuntime.session.isStreaming ? `⏳ running tool: ${event.toolName}` : "⏳ streaming...", ctx);
      return;
    }

    if (event.type === "turn_end") {
      setOverlayStatus("⏳ streaming...", ctx);
      return;
    }

    if (
      event.type === "message_start" ||
      event.type === "message_update" ||
      event.type === "message_end" ||
      event.type === "turn_start"
    ) {
      syncUi(ctx);
    }
  }

  function subscribeOverlayToActiveBtwSession(ctx?: ExtensionContext | ExtensionCommandContext): void {
    const sessionRuntime = activeBtwSession;
    if (!sessionRuntime || sessionRuntime.subscriptions.size > 0) {
      return;
    }

    const unsubscribe = sessionRuntime.session.subscribe((event: AgentSessionEvent) => {
      handleBtwSessionEvent(sessionRuntime, event, ctx);
    });
    sessionRuntime.subscriptions.add(unsubscribe);
  }

  function requestBtwSessionAbort(sessionRuntime: BtwSessionRuntime): Promise<void> {
    sessionRuntime.abortPromise ??= Promise.resolve()
      .then(() => sessionRuntime.session.abort())
      .catch(() => {
        // Ignore abort errors during BTW cancellation/replacement/shutdown.
      });
    return sessionRuntime.abortPromise;
  }

  async function disposeBtwSession(): Promise<void> {
    const current = activeBtwSession;
    activeBtwSession = null;
    if (!current) {
      return;
    }

    clearBtwSessionSubscriptions(current);
    await requestBtwSessionAbort(current);
    await disposeChildSession(current.session, current.hasExtensions, current.workspace);
  }

  function parentExtensionPaths(): string[] {
    return [
      ...pi.getAllTools().map((tool) => tool.sourceInfo.path),
      ...pi.getCommands().flatMap((command) => command.sourceInfo ? [command.sourceInfo.path] : []),
    ];
  }

  /** Runs the child's extension lifecycle headlessly; startup errors stop child creation. */
  async function bindChildExtensions(ctx: ExtensionCommandContext, session: AgentSession): Promise<void> {
    const startupErrors: string[] = [];
    let starting = true;
    await session.bindExtensions({
      onError: (error) => {
        const message = `${error.extensionPath}: ${error.error}`;
        if (starting) startupErrors.push(message);
        else notify(ctx, `BTW extension error: ${message}`, "error");
      },
    });
    starting = false;
    if (startupErrors.length > 0) throw new Error(startupErrors.join("\n"));
  }

  async function disposeChildSession(session: AgentSession, hasExtensions: boolean, workspace?: BtwSshWorkspace): Promise<void> {
    try {
      if (hasExtensions) {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      }
    } finally {
      try {
        session.dispose();
      } finally {
        await workspace?.dispose();
      }
    }
  }

  async function dismissOverlaySession(): Promise<void> {
    invalidateBtwLifecycle();
    dismissOverlay();
    await disposeBtwSession();
  }

  /**
   * Escape behaves differently depending on whether the BTW side session is
   * currently doing work:
   *
   * - streaming: the first Escape aborts the in-flight request but keeps the
   *   overlay open (so the partial transcript stays readable and the thread
   *   remains usable). A second Escape dismisses, even while cancellation settles.
   * - idle: Escape dismisses the overlay immediately (previous behavior).
   */
  async function dismissOrAbortOverlaySession(): Promise<void> {
    const sessionRuntime = activeBtwSession;
    if (sessionRuntime?.session.isStreaming && !sessionRuntime.abortPromise) {
      setOverlayStatus("⏹ Aborting. Press Esc again to dismiss the BTW overlay.");
      await requestBtwSessionAbort(sessionRuntime);
      if (activeBtwSession === sessionRuntime && overlayRuntime) {
        setOverlayStatus("⏹ Aborted. Press Esc again to dismiss the BTW overlay.");
      }
      return;
    }
    await dismissOverlaySession();
  }

  async function resolveBtwModel(
    ctx: ExtensionCommandContext,
    notifyOnFallback = false,
  ): Promise<ResolvedBtwModel> {
    if (btwModelOverride) {
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(btwModelOverride);
      if (hasUsableModelAuth(ctx, btwModelOverride, auth)) {
        return {
          model: btwModelOverride,
          source: "override",
          configuredOverride: btwModelOverride,
        };
      }

      const fallbackReason = ctx.model
        ? `Configured BTW model ${formatModelRef(btwModelOverride)} has no credentials. Falling back to main model ${formatModelRef(
            ctx.model,
          )}.`
        : `Configured BTW model ${formatModelRef(btwModelOverride)} has no credentials, and no main model is active.`;
      if (notifyOnFallback) {
        notify(ctx, fallbackReason, "warning");
      }

      if (ctx.model) {
        return {
          model: ctx.model,
          source: "main",
          configuredOverride: btwModelOverride,
          fallbackReason,
        };
      }

      return {
        model: null,
        source: "none",
        configuredOverride: btwModelOverride,
        fallbackReason,
      };
    }

    if (ctx.model) {
      return {
        model: ctx.model,
        source: "main",
        configuredOverride: null,
      };
    }

    return {
      model: null,
      source: "none",
      configuredOverride: null,
    };
  }

  async function resolveBtwSettings(
    ctx: ExtensionCommandContext,
    notifyOnFallback = false,
  ): Promise<ResolvedBtwSettings> {
    const resolvedModel = await resolveBtwModel(ctx, notifyOnFallback);
    const thinkingLevel = btwThinkingOverride ?? (pi.getThinkingLevel() as SessionThinkingLevel);

    return {
      model: resolvedModel.model,
      modelSource: resolvedModel.source,
      configuredModelOverride: resolvedModel.configuredOverride,
      thinkingLevel,
      thinkingSource: btwThinkingOverride ? "override" : "main",
      fallbackReason: resolvedModel.fallbackReason,
    };
  }

  function describeResolvedModel(settings: ResolvedBtwSettings): string {
    if (!settings.model) {
      if (settings.configuredModelOverride && settings.fallbackReason) {
        return `BTW model unavailable. ${settings.fallbackReason}`;
      }
      return "BTW model unavailable. No active model selected.";
    }

    const source =
      settings.modelSource === "override"
        ? "override"
        : settings.configuredModelOverride
          ? "inherited fallback"
          : "inherits main thread";
    return `BTW model: ${formatModelRef(settings.model)} (${source}).${
      settings.fallbackReason ? ` ${settings.fallbackReason}` : ""
    }`;
  }

  function describeResolvedThinking(settings: ResolvedBtwSettings): string {
    const source = settings.thinkingSource === "override" ? "override" : "inherits main thread";
    return `BTW thinking: ${settings.thinkingLevel} (${source}).`;
  }

  async function setBtwModelOverride(ctx: ExtensionCommandContext, nextModel: SessionModel | null): Promise<void> {
    invalidateBtwLifecycle();
    btwModelOverride = nextModel;
    const details: BtwModelOverrideDetails = nextModel
      ? { action: "set", timestamp: Date.now(), provider: nextModel.provider, id: nextModel.id, api: nextModel.api }
      : { action: "clear", timestamp: Date.now() };
    pi.appendEntry(BTW_MODEL_OVERRIDE_TYPE, details);
    await disposeBtwSession();
    const settings = await resolveBtwSettings(ctx);
    const message = nextModel
      ? `BTW model override set to ${formatModelRef(nextModel)}.`
      : "BTW model override cleared. BTW now inherits the main thread model.";
    setOverlayStatus(message, ctx);
    notify(ctx, `${message} ${describeResolvedModel(settings)}`, "info");
  }

  async function setBtwThinkingOverride(
    ctx: ExtensionCommandContext,
    nextThinkingLevel: SessionThinkingLevel | null,
  ): Promise<void> {
    invalidateBtwLifecycle();
    btwThinkingOverride = nextThinkingLevel;
    const details: BtwThinkingOverrideDetails = nextThinkingLevel
      ? { action: "set", timestamp: Date.now(), thinkingLevel: nextThinkingLevel }
      : { action: "clear", timestamp: Date.now() };
    pi.appendEntry(BTW_THINKING_OVERRIDE_TYPE, details);
    await disposeBtwSession();
    const settings = await resolveBtwSettings(ctx);
    const message = nextThinkingLevel
      ? `BTW thinking override set to ${nextThinkingLevel}.`
      : "BTW thinking override cleared. BTW now inherits the main thread thinking level.";
    setOverlayStatus(message, ctx);
    notify(ctx, `${message} ${describeResolvedThinking(settings)}`, "info");
  }

  async function createBtwSubSession(
    ctx: ExtensionCommandContext,
    mode: BtwThreadMode,
    settings: ResolvedBtwSettings,
  ): Promise<BtwSessionRuntime> {
    if (!settings.model) {
      throw new Error(settings.fallbackReason || "No active model selected.");
    }

    const agentDir = getAgentDir();
    const sources = mode === "readonly" ? [] : await readBtwExtensionSources({
      cwd: ctx.cwd,
      agentDir,
      projectTrusted: ctx.isProjectTrusted(),
    });
    const providerSources = await readBtwProviderExtensionSources({
      cwd: ctx.cwd,
      agentDir,
      projectTrusted: ctx.isProjectTrusted(),
    });
    const modelRuntimeOptions = await createBtwModelRuntimeOptions(ctx, settings.model);
    const extensionResources = sources.length > 0 || providerSources.length > 0 ? await loadBtwExtensionResources({
      cwd: ctx.cwd,
      agentDir,
      sources,
      providerSources,
      parentExtensionPaths: parentExtensionPaths(),
    }) : undefined;
    const sessionManager = SessionManager.inMemory(ctx.cwd);
    const { messages: seedMessages, sideThreadStartIndex } = buildBtwSeedState(ctx, pendingThread, mode, settings.model);

    // The session manager is the source of provider context. Seed it before
    // creating the AgentSession so its initial context includes these messages.
    for (const message of seedMessages) {
      sessionManager.appendMessage(message);
    }

    const builtinTools = BTW_TOOLS_BY_MODE[mode];
    const workspaceMode = await readBtwWorkspaceMode({ cwd: ctx.cwd, agentDir, projectTrusted: ctx.isProjectTrusted() });
    const workspace = workspaceMode === "ssh" ? await createBtwSshWorkspace(pi, ctx, mode === "readonly") : undefined;
    const workspaceIdentity = workspace?.identity ?? `local:${ctx.cwd}`;
    if (pendingThread.some((entry) => (entry.workspaceIdentity ?? `local:${ctx.cwd}`) !== workspaceIdentity)) {
      await workspace?.dispose();
      throw new Error("BTW workspace differs from its saved thread. Run /btw:clear before continuing.");
    }
    let childSession: AgentSession | undefined;
    const sessionOptions: CreateAgentSessionOptions = {
      cwd: ctx.cwd,
      sessionManager,
      model: settings.model,
      ...modelRuntimeOptions,
      thinkingLevel: settings.thinkingLevel,
      ...(workspace ? { customTools: workspace.tools } : {}),
      // Extension tool sessions need a live registry for tools registered at startup
      // or later. Read-only and provider-only sessions keep the structural built-in allowlist.
      ...(sources.length > 0 ? { noTools: "builtin" as const } : { tools: [...builtinTools] }),
      resourceLoader: createBtwResourceLoader(
        ctx, parentSystemPrompt(ctx), () => childSession?.getActiveToolNames() ?? builtinTools, [BTW_SYSTEM_PROMPT], extensionResources, workspace?.label,
      ),
    };
    let created: Awaited<ReturnType<typeof createAgentSession>>;
    try {
      created = await createAgentSession(sessionOptions);
    } catch (error) {
      await workspace?.dispose();
      throw error;
    }
    const { session, extensionsResult } = created;
    childSession = session;
    const hasExtensions = !!extensionResources;
    if (hasExtensions) {
      try {
        if (extensionsResult.errors.length > 0) {
          throw new Error(extensionsResult.errors.map((error) => `${error.path}: ${error.error}`).join("\n"));
        }
        const collectToolNames = () => {
          const builtinNames = new Set(["read", "bash", "edit", "write", "grep", "find", "ls", "powershell"]);
          const extensionNames = new Set<string>();
          for (const extension of extensionsResult.extensions) {
            for (const name of extension.tools.keys()) {
              if (builtinNames.has(name) || extensionNames.has(name)) {
                throw new Error(`BTW extension tool name collision: ${name}.`);
              }
              extensionNames.add(name);
            }
          }
          return [...extensionNames];
        };
        session.setActiveToolsByName([...builtinTools, ...collectToolNames()]);
        await bindChildExtensions(ctx, session);
        collectToolNames();
      } catch (error) {
        try {
          await session.abort();
        } finally {
          await disposeChildSession(session, true, workspace);
        }
        throw error;
      }
    }

    return { session, mode, subscriptions: new Set(), sideThreadStartIndex, promptQueue: Promise.resolve(), hasExtensions, workspace, workspaceIdentity };
  }

  function ensureBtwSession(ctx: ExtensionCommandContext, mode: BtwThreadMode): Promise<BtwSessionRuntime | null> {
    const generation = btwLifecycleGeneration;
    // Composer-only commands can overlap while npm resolution is in flight.
    // Serialize creation so they reuse one child and never race package installs.
    const creation = btwSessionCreationQueue.then(() => createOrReuseBtwSession(ctx, mode, generation));
    btwSessionCreationQueue = creation.then(() => {}, () => {});
    return creation;
  }

  async function createOrReuseBtwSession(
    ctx: ExtensionCommandContext,
    mode: BtwThreadMode,
    generation: number,
  ): Promise<BtwSessionRuntime | null> {
    if (generation !== btwLifecycleGeneration) return null;
    const settings = await resolveBtwSettings(ctx, true);
    if (generation !== btwLifecycleGeneration || !settings.model) {
      return null;
    }

    if (activeBtwSession?.mode === mode) {
      try {
        activeBtwSession.workspace?.assertCurrent();
        return activeBtwSession;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setOverlayStatus(message, ctx);
        notify(ctx, message, "error");
        return null;
      }
    }

    await disposeBtwSession();
    if (generation !== btwLifecycleGeneration) return null;
    try {
      const created = await createBtwSubSession(ctx, mode, settings);
      if (generation !== btwLifecycleGeneration) {
        await requestBtwSessionAbort(created);
        await disposeChildSession(created.session, created.hasExtensions, created.workspace);
        return null;
      }
      activeBtwSession = created;
      // Once a remote workspace has been observed, keep the retained
      // transcript conservative until reset/restore discards its remote tool
      // slots. A later local child must not upgrade old remote entries.
      if (created.workspace) btwWorkspaceIsLocal = false;
    } catch (error) {
      if (generation !== btwLifecycleGeneration) return null;
      const message = `Could not start BTW session: ${error instanceof Error ? error.message : String(error)}`;
      setOverlayStatus(message, ctx);
      notify(ctx, message, "error");
      return null;
    }
    return activeBtwSession;
  }

  async function ensureOverlay(ctx: ExtensionCommandContext | ExtensionContext): Promise<void> {
    if (!canRenderBtwOverlay(ctx)) {
      return;
    }
    lastUiContext = ctx;

    if (overlayRuntime?.handle) {
      subscribeOverlayToActiveBtwSession(ctx);
      focusOverlay();
      return;
    }

    const runtime: OverlayRuntime = {};
    const closeRuntime = () => {
      if (runtime.closed) {
        return;
      }
      runtime.closed = true;
      if (activeBtwSession) {
        clearBtwSessionSubscriptions(activeBtwSession);
      }
      if (overlayRuntime === runtime) {
        overlayRuntime = null;
      }
      transcriptDisplay?.detachTui();
      btwToolComponents?.detachTui();
      runtime.finish?.();
    };

    runtime.close = closeRuntime;
    overlayRuntime = runtime;

    void ctx.ui
      .custom<void>(
        async (tui, theme, keybindings, done) => {
          // Route native tool component repaint requests (streaming bash
          // output, elapsed-time intervals) to the live TUI. The thread-owned
          // display keeps message/tool components across close/reopen.
          const display = ensureBtwTranscriptDisplay(theme, tui);
          runtime.theme = theme;
          runtime.tui = tui;
          runtime.finish = () => {
            done();
          };

          const overlay = new BtwOverlayComponent(
            tui,
            theme,
            keybindings,
            () => transcriptState.entries,
            () => transcriptMutations.version,
            () => transcriptState.toolComponents,
            () => overlayStatus,
            () => pendingMode,
            () => overlayWidthMode,
            (value) => {
              void submitFromOverlay(ctx, value);
            },
            () => {
              void dismissOrAbortOverlaySession();
            },
            () => {
              overlayRuntime?.handle?.unfocus();
              overlayRuntime?.refresh?.();
            },
            () => {
              void toggleOverlayWidth(ctx);
            },
            () => activeBtwSession?.workspace?.label ?? "local",
            (toolName) => btwToolDisplay.resolveToolDefinition(toolName),
            undefined,
            display,
            false,
            () => overlayHeightMode,
            () => toggleOverlayHeight(ctx),
          );

          overlay.focused = runtime.handle?.isFocused() ?? true;
          overlay.setDraft(overlayDraft);
          runtime.setDraft = (value) => {
            overlay.setDraft(value);
          };
          runtime.refresh = () => {
            overlay.focused = runtime.handle?.isFocused() ?? false;
            overlay.refresh();
          };
          runtime.setDisplay = (nextDisplay) => {
            overlay.setTranscriptDisplay(nextDisplay);
          };
          runtime.close = () => {
            overlayDraft = overlay.getDraft();
            closeRuntime();
          };

          subscribeOverlayToActiveBtwSession(ctx);

          if (runtime.closed) {
            done();
          }

          return overlay;
        },
        {
          overlay: true,
          overlayOptions: getOverlayOptions(),
          onHandle: (handle) => {
            runtime.handle = handle;
            handle.focus();
            if (runtime.closed) {
              closeRuntime();
            }
          },
        },
      )
      .catch((error) => {
        if (overlayRuntime === runtime) {
          overlayRuntime = null;
        }
        notify(ctx, error instanceof Error ? error.message : String(error), "error");
      });
  }

  async function dispatchBtwCommand(name: string, args: string, ctx: ExtensionCommandContext): Promise<boolean> {
    const trimmedArgs = args.trim();

    if (name === "btw") {
      const { question, save } = parseBtwArgs(trimmedArgs);
      if (!question) {
        if (!canRenderBtwOverlay(ctx)) {
          notifyInlineQuestionRequired(ctx, "/btw");
          return true;
        }
        await ensureBtwSession(ctx, pendingMode);
        await ensureOverlay(ctx);
        return true;
      }

      if (pendingMode !== "contextual") {
        await resetThread(ctx, true, "contextual");
      }

      await startBtw(ctx, question, save, "contextual");
      return true;
    }

    if (name === "btw:tangent") {
      const { question, save } = parseBtwArgs(trimmedArgs);
      if (!question && !canRenderBtwOverlay(ctx)) {
        notifyInlineQuestionRequired(ctx, "/btw:tangent");
        return true;
      }
      if (pendingMode !== "tangent") {
        await resetThread(ctx, true, "tangent");
      }

      if (!question) {
        await ensureBtwSession(ctx, "tangent");
        await ensureOverlay(ctx);
        return true;
      }

      await startBtw(ctx, question, save, "tangent");
      return true;
    }

    if (name === "btw:ask") {
      const { question, save } = parseBtwArgs(trimmedArgs);
      if (!question && !canRenderBtwOverlay(ctx)) {
        notifyInlineQuestionRequired(ctx, "/btw:ask");
        return true;
      }

      // Read-only mode is a distinct capability boundary, so switching into it
      // resets the thread and lets ensureBtwSession recreate the child session.
      if (pendingMode !== "readonly") {
        await resetThread(ctx, true, "readonly");
      }

      if (!question) {
        await ensureBtwSession(ctx, "readonly");
        await ensureOverlay(ctx);
        return true;
      }

      await startBtw(ctx, question, save, "readonly");
      return true;
    }

    if (name === "btw:new") {
      const { question, save } = parseBtwArgs(trimmedArgs);
      if (!question && !canRenderBtwOverlay(ctx)) {
        notifyInlineQuestionRequired(ctx, "/btw:new");
        return true;
      }

      await resetThread(ctx, true, "contextual");
      if (question) {
        await startBtw(ctx, question, save, "contextual");
      } else {
        await ensureBtwSession(ctx, "contextual");
        setOverlayStatus("Started a fresh BTW thread.", ctx);
        await ensureOverlay(ctx);
        notify(ctx, "Started a fresh BTW thread.", "info");
      }
      return true;
    }

    if (name === "btw:clear") {
      await resetThread(ctx);
      dismissOverlay();
      notify(ctx, "Cleared BTW thread.", "info");
      return true;
    }

    if (name === "btw:copy") {
      // Wait for an in-flight turn so the copied answer is the one the user just saw.
      await btwSubmissionQueue;
      const copyAll = /(?:^|\s)--all(?=\s|$)/.test(trimmedArgs);
      const thread = getPendingThreadForHandoff();
      const text = copyAll ? formatThread(thread) : (pendingThread.at(-1)?.answer.trim() ?? "");

      if (!text) {
        notify(ctx, copyAll ? "No BTW thread to copy." : "No BTW answer to copy yet.", "warning");
        return true;
      }

      try {
        await copyToClipboard(text);
        const message = copyAll
          ? `Copied the BTW thread (${thread.length} exchange${thread.length === 1 ? "" : "s"}) to the clipboard.`
          : "Copied the last BTW answer to the clipboard.";
        setOverlayStatus(message, ctx);
        notify(ctx, message, "info");
      } catch (error) {
        const message = `Could not copy to the clipboard: ${error instanceof Error ? error.message : String(error)}`;
        setOverlayStatus(message, ctx);
        notify(ctx, message, "error");
      }
      return true;
    }

    if (name === "btw:compact") {
      await btwSubmissionQueue;
      if (pendingThread.length === 0 && !activeBtwSession) {
        notify(ctx, "No BTW thread to compact.", "warning");
        return true;
      }

      if (activeBtwSession?.compactionPromise) {
        notify(ctx, "A compaction is already running.", "warning");
        return true;
      }

      setOverlayStatus("⏳ compacting the BTW context...", ctx);
      await ensureOverlay(ctx);

      try {
        const sessionRuntime = activeBtwSession ?? (await ensureBtwSession(ctx, pendingMode));
        if (!sessionRuntime) {
          const message = "Compaction failed. Thread preserved.";
          setOverlayStatus(message, ctx);
          notify(ctx, message, "error");
          return true;
        }
        await sessionRuntime.promptQueue;
        await sessionRuntime.abortPromise;
        if (activeBtwSession !== sessionRuntime) {
          throw new Error("BTW session closed before compaction completed.");
        }

        const compaction = sessionRuntime.session.compact(trimmedArgs || undefined);
        // Publish the in-flight compaction before awaiting it so a turn submitted now
        // queues behind it instead of hitting pi's "compaction in progress" rejection.
        sessionRuntime.compactionPromise = compaction.then(
          () => {},
          () => {},
        );
        try {
          await compaction;
        } finally {
          sessionRuntime.compactionPromise = undefined;
        }

        // The hidden thread is the source of truth for handoff from now on: compaction
        // replaces the child's messages, so the seeded offset no longer lines up.
        sessionRuntime.compacted = true;
        const message = "Compacted the BTW session context. Hidden thread preserved.";
        setOverlayStatus(message, ctx);
        notify(ctx, message, "info");
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        if (/Nothing to compact/i.test(errorMessage)) {
          const message = "The BTW thread is too small to compact. Thread preserved.";
          setOverlayStatus(message, ctx);
          notify(ctx, message, "warning");
        } else if (/Already compacted/i.test(errorMessage)) {
          const message = "This BTW thread is already compacted.";
          setOverlayStatus(message, ctx);
          notify(ctx, message, "warning");
        } else {
          setOverlayStatus("Compaction failed. Thread preserved.", ctx);
          notify(ctx, errorMessage, "error");
        }
      }
      return true;
    }

    if (name === "btw:model") {
      const parsed = parseBtwModelArgs(trimmedArgs);
      if (parsed.action === "invalid") {
        setOverlayStatus(parsed.message, ctx);
        notify(ctx, parsed.message, "error");
        return true;
      }

      if (parsed.action === "show") {
        const settings = await resolveBtwSettings(ctx);
        const message = describeResolvedModel(settings);
        setOverlayStatus(message, ctx);
        notify(ctx, message, settings.model ? "info" : "warning");
        return true;
      }

      if (parsed.action === "clear") {
        await setBtwModelOverride(ctx, null);
        return true;
      }
      const ref = parsed.model;
      const resolved = ctx.modelRegistry.find(ref.provider, ref.id);
      if (!resolved) {
        const message = `Unknown model ${ref.provider}/${ref.id}. Use /login or /models to add it before setting it as the BTW override.`;
        setOverlayStatus(message, ctx);
        notify(ctx, message, "error");
        return true;
      }
      await setBtwModelOverride(ctx, resolved);
      return true;
    }

    if (name === "btw:thinking") {
      const parsed = parseBtwThinkingArgs(trimmedArgs);
      if (parsed.action === "show") {
        const settings = await resolveBtwSettings(ctx);
        const message = describeResolvedThinking(settings);
        setOverlayStatus(message, ctx);
        notify(ctx, message, "info");
        return true;
      }

      await setBtwThinkingOverride(ctx, parsed.action === "clear" ? null : parsed.thinkingLevel);
      return true;
    }

    if (name === "btw:inject") {
      await btwSubmissionQueue;
      if (pendingThread.length === 0) {
        notify(ctx, "No BTW thread to inject.", "warning");
        return true;
      }

      setOverlayStatus("⏳ injecting into the main session...", ctx);
      await ensureOverlay(ctx);

      try {
        const { thread } = await getBtwHandoffThread(ctx);
        const instructions = trimmedArgs;
        const content = instructions
          ? `Here is a side conversation I had. ${instructions}\n\n${formatThread(thread)}`
          : `Here is a side conversation I had for additional context:\n\n${formatThread(thread)}`;

        sendThreadToMain(ctx, content);
        const count = thread.length;
        await resetThread(ctx);
        dismissOverlay();
        notify(ctx, `Injected BTW thread (${count} exchange${count === 1 ? "" : "s"}).`, "info");
      } catch (error) {
        setOverlayStatus("Inject failed. Thread preserved for retry or summarize.", ctx);
        notify(ctx, error instanceof Error ? error.message : String(error), "error");
      }
      return true;
    }

    if (name === "btw:summarize") {
      await btwSubmissionQueue;
      if (pendingThread.length === 0) {
        notify(ctx, "No BTW thread to summarize.", "warning");
        return true;
      }

      setOverlayStatus("⏳ summarizing...", ctx);
      await ensureOverlay(ctx);

      try {
        const { thread } = await getBtwHandoffThread(ctx);
        const summary = await summarizeThread(ctx, thread);
        const instructions = trimmedArgs;
        const content = instructions
          ? `Here is a summary of a side conversation I had. ${instructions}\n\n${summary}`
          : `Here is a summary of a side conversation I had:\n\n${summary}`;

        sendThreadToMain(ctx, content);
        const count = thread.length;
        await resetThread(ctx);
        dismissOverlay();
        notify(ctx, `Injected BTW summary (${count} exchange${count === 1 ? "" : "s"}).`, "info");
      } catch (error) {
        setOverlayStatus("Summarize failed. Thread preserved for retry or injection.", ctx);
        notify(ctx, error instanceof Error ? error.message : String(error), "error");
      }
      return true;
    }

    return false;
  }

  function parseOverlayBtwCommand(value: string): { name: string; args: string } | null {
    const trimmed = value.trim();
    const match = trimmed.match(/^\/(\S+)(?:\s+([\s\S]*))?$/);
    if (!match || !BTW_COMMANDS.some((command) => command.name === match[1])) {
      return null;
    }

    return {
      name: match[1] === "side" ? "btw" : match[1],
      args: match[2]?.trim() ?? "",
    };
  }

  async function submitFromOverlay(ctx: ExtensionCommandContext | ExtensionContext, value: string): Promise<void> {
    const question = value.trim();
    if (!question) {
      setOverlayStatus("Enter a BTW prompt before submitting.", ctx);
      return;
    }

    if (!("getSystemPrompt" in ctx)) {
      setOverlayStatus("BTW overlay submit requires a command context. Reopen BTW from a command.", ctx);
      return;
    }

    const cmdCtx = ctx as ExtensionCommandContext;
    const btwCommand = parseOverlayBtwCommand(question);
    if (btwCommand) {
      setOverlayDraft("");
      await dispatchBtwCommand(btwCommand.name, btwCommand.args, cmdCtx);
      return;
    }

    setOverlayDraft("");
    setOverlayStatus("⏳ streaming...", ctx);
    syncUi(ctx);
    await runBtw(cmdCtx, question, false, pendingMode);
  }

  async function resetThread(
    ctx: ExtensionContext | ExtensionCommandContext,
    persist = true,
    mode: BtwThreadMode = "contextual",
  ): Promise<void> {
    invalidateBtwLifecycle();
    const openRuntime = overlayRuntime;
    await disposeBtwSession();
    disposeBtwTranscriptDisplay();
    btwWorkspaceIsLocal = true;
    pendingThread = [];
    pendingMode = mode;
    transcriptState = createEmptyTranscriptState(btwToolDisplay.resolveToolDefinition, ctx.cwd);
    transcriptMutations.bump();
    if (overlayRuntime === openRuntime && openRuntime?.theme && openRuntime.tui) {
      const display = ensureBtwTranscriptDisplay(openRuntime.theme, openRuntime.tui);
      openRuntime.setDisplay?.(display);
    }
    setOverlayDraft("");
    setOverlayStatus(null, ctx);
    if (persist) {
      const details: BtwResetDetails = { timestamp: Date.now(), mode };
      pi.appendEntry(BTW_RESET_TYPE, details);
    }
    syncUi(ctx);
  }

  async function restoreThread(ctx: ExtensionContext): Promise<void> {
    invalidateBtwLifecycle();
    const openRuntime = overlayRuntime;
    await disposeBtwSession();
    disposeBtwTranscriptDisplay();
    btwWorkspaceIsLocal = true;
    pendingThread = [];
    pendingMode = "contextual";
    btwModelOverride = null;
    btwThinkingOverride = null;
    transcriptState = createEmptyTranscriptState(btwToolDisplay.resolveToolDefinition, ctx.cwd);
    transcriptMutations.bump();
    if (overlayRuntime === openRuntime && openRuntime?.theme && openRuntime.tui) {
      const display = ensureBtwTranscriptDisplay(openRuntime.theme, openRuntime.tui);
      openRuntime.setDisplay?.(display);
    }
    overlayDraft = "";
    lastUiContext = ctx;
    overlayStatus = null;

    const branch = ctx.sessionManager.getBranch();
    let lastResetIndex = -1;

    for (let i = 0; i < branch.length; i++) {
      if (isCustomEntry(branch[i], BTW_MODEL_OVERRIDE_TYPE)) {
        const details = (branch[i] as unknown as { data?: BtwModelOverrideDetails }).data;
        if (details?.action === "set") {
          const resolved = ctx.modelRegistry.find(details.provider, details.id);
          if (resolved) {
            btwModelOverride = resolved;
          } else {
            // Configured override is no longer in the registry; drop it on restore.
            btwModelOverride = null;
          }
        } else if (details?.action === "clear") {
          btwModelOverride = null;
        }
      }

      if (isCustomEntry(branch[i], BTW_THINKING_OVERRIDE_TYPE)) {
        const details = (branch[i] as unknown as { data?: BtwThinkingOverrideDetails }).data;
        btwThinkingOverride =
          details?.action === "set"
            ? details.thinkingLevel
            : details?.action === "clear"
              ? null
              : btwThinkingOverride;
      }

      if (isCustomEntry(branch[i], BTW_RESET_TYPE)) {
        lastResetIndex = i;
        const details = (branch[i] as unknown as { data?: BtwResetDetails }).data;
        pendingMode = details?.mode ?? "contextual";
      }
    }

    for (const entry of branch.slice(lastResetIndex + 1)) {
      if (!isCustomEntry(entry, BTW_ENTRY_TYPE)) {
        continue;
      }

      const details = (entry as unknown as { data?: BtwDetails }).data;
      if (!details?.question || !details.answer) {
        continue;
      }

      const normalizedDetails: BtwDetails = {
        ...details,
        api: details.api || ctx.model?.api || "openai-responses",
      };

      pendingThread.push(normalizedDetails);
      appendPersistedTranscriptTurn(transcriptState, normalizedDetails);
    }

    syncUi(ctx);
  }

  // Pi's interactive loop awaits command handlers, so waiting for the answer here
  // would hold every main-editor submit until BTW finishes. The overlay shows the
  // turn in the TUI; other modes deliver the answer as a session note, so a one-shot
  // run has to wait for it.
  function startBtw(
    ctx: ExtensionCommandContext,
    question: string,
    saveRequested: boolean,
    mode: BtwThreadMode,
  ): Promise<void> {
    const turn = runBtw(ctx, question, saveRequested, mode);
    if (!canRenderBtwOverlay(ctx)) {
      return turn;
    }
    turn.catch((error) => notify(ctx, error instanceof Error ? error.message : String(error), "error"));
    return Promise.resolve();
  }

  async function runBtw(
    ctx: ExtensionCommandContext,
    question: string,
    saveRequested: boolean,
    mode: BtwThreadMode,
  ): Promise<void> {
    const generation = btwLifecycleGeneration;
    const submission = btwSubmissionQueue.then(async () => {
      if (generation !== btwLifecycleGeneration) {
        return;
      }
      await executeBtw(ctx, question, saveRequested, mode, generation);
    });
    btwSubmissionQueue = submission.catch(() => {});
    await submission;
  }

  async function executeBtw(
    ctx: ExtensionCommandContext,
    question: string,
    saveRequested: boolean,
    mode: BtwThreadMode,
    generation: number,
  ): Promise<void> {
    const isCurrentGeneration = () => generation === btwLifecycleGeneration;
    lastUiContext = ctx;
    const settings = await resolveBtwSettings(ctx);
    if (!isCurrentGeneration()) {
      return;
    }
    const model = settings.model;
    if (!model) {
      const message = settings.fallbackReason || "No active model selected.";
      setOverlayStatus(message, ctx);
      notify(ctx, message, "error");
      return;
    }

    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
    if (!isCurrentGeneration()) {
      return;
    }
    if (!hasUsableModelAuth(ctx, model, auth)) {
      const message = auth.ok ? `No credentials available for ${model.provider}/${model.id}.` : auth.error;
      setOverlayStatus(message, ctx);
      notify(ctx, message, "error");
      await ensureOverlay(ctx);
      return;
    }

    const sessionRuntime = await ensureBtwSession(ctx, mode);
    if (!isCurrentGeneration()) {
      if (sessionRuntime && activeBtwSession === sessionRuntime) {
        await disposeBtwSession();
      }
      return;
    }
    if (!sessionRuntime) {
      return;
    }

    const session = sessionRuntime.session;
    const wasBusy = !ctx.isIdle();
    const overlayAvailable = canRenderBtwOverlay(ctx);
    pendingMode = mode;
    const thinkingLevel = settings.thinkingLevel;

    let releasePromptTurn!: () => void;
    const previousPromptTurns = sessionRuntime.promptQueue;
    const currentPromptTurn = new Promise<void>((resolve) => {
      releasePromptTurn = resolve;
    });
    sessionRuntime.promptQueue = previousPromptTurns.then(() => currentPromptTurn);

    if (session.isStreaming || sessionRuntime.abortPromise) {
      setOverlayStatus("⏳ waiting for the current BTW turn to finish...", ctx);
    }
    await previousPromptTurns;
    if (activeBtwSession !== sessionRuntime) {
      releasePromptTurn();
      return;
    }

    if (sessionRuntime.abortPromise) {
      setOverlayStatus("⏳ waiting for cancellation to finish...", ctx);
      await sessionRuntime.abortPromise;
      if (activeBtwSession !== sessionRuntime) {
        releasePromptTurn();
        return;
      }
    }

    // pi rejects prompt() while a manual compaction is in progress.
    await sessionRuntime.compactionPromise;
    if (activeBtwSession !== sessionRuntime) {
      releasePromptTurn();
      return;
    }

    if (!isCurrentGeneration()) {
      releasePromptTurn();
      return;
    }

    sessionRuntime.abortPromise = undefined;
    setOverlayStatus("⏳ streaming...", ctx);
    await ensureOverlay(ctx);

    try {
      sessionRuntime.workspace?.assertCurrent();
      await session.prompt(question, { source: "extension" });
      if (!isCurrentGeneration()) {
        return;
      }

      const response = getLastAssistantMessage(session);
      if (!response) {
        throw new Error("BTW request finished without a response.");
      }
      if (response.stopReason === "aborted") {
        const abortedTurnId = transcriptState.currentTurnId ?? transcriptState.lastTurnId;
        btwToolComponents?.finishPending();
        if (abortedTurnId !== null) transcriptMutations.finishTurn(transcriptState, abortedTurnId, "aborted");
        setOverlayStatus("⏹ Aborted. Press Esc again to dismiss the BTW overlay.", ctx);
        return;
      }
      if (response.stopReason === "error") {
        throw new Error(explainProviderOwnershipError(response.errorMessage || "BTW request failed."));
      }

      const completedTurnId = transcriptState.lastTurnId ?? transcriptState.currentTurnId;
      const streamedThinking =
        completedTurnId === null ? "" : findLatestEntry(transcriptState, completedTurnId, "thinking")?.text;
      const answer = extractAnswer(response);
      const thinking = extractThinking(response) || streamedThinking || "";

      const details: BtwDetails = {
        question,
        thinking,
        answer,
        provider: model.provider,
        model: model.id,
        api: model.api,
        thinkingLevel,
        timestamp: Date.now(),
        usage: response.usage,
        workspaceIdentity: sessionRuntime.workspaceIdentity,
      };

      pendingThread.push(details);
      pi.appendEntry(BTW_ENTRY_TYPE, details);

      const saveState = saveVisibleBtwNote(pi, details, saveRequested || !overlayAvailable, wasBusy);
      if (!overlayAvailable) {
        const message =
          saveState === "queued"
            ? "BTW response queued to display after the current turn finishes."
            : "Displayed BTW response in the session.";
        notify(ctx, message, "info");
        setOverlayStatus(message, ctx);
      } else if (saveState === "saved") {
        notify(ctx, "Saved BTW note to the session.", "info");
        setOverlayStatus("Saved BTW note to the session.", ctx);
      } else if (saveState === "queued") {
        notify(ctx, "BTW note queued to save after the current turn finishes.", "info");
        setOverlayStatus("BTW note queued to save after the current turn finishes.", ctx);
      } else {
        setOverlayStatus("Ready for a follow-up. Hidden BTW thread updated.", ctx);
      }
    } catch (error) {
      if (!isCurrentGeneration()) {
        return;
      }
      const errorMessage = error instanceof Error ? error.message : String(error);
      setTranscriptFailure(transcriptState, errorMessage);
      setOverlayStatus("Request failed. Thread preserved for retry or follow-up.", ctx);
      notify(ctx, errorMessage, "error");
      await disposeBtwSession();
    } finally {
      releasePromptTurn();
      syncUi(ctx);
    }
  }

  function getPendingThreadForHandoff(): BtwHandoffExchange[] {
    return pendingThread.map((entry) => ({ user: entry.question, assistant: entry.answer }));
  }

  async function getBtwHandoffThread(
    ctx: ExtensionCommandContext,
  ): Promise<{ sessionRuntime: BtwSessionRuntime | null; thread: BtwHandoffExchange[] }> {
    const pendingSubmissions = btwSubmissionQueue;
    await pendingSubmissions;

    const sessionRuntime = activeBtwSession ?? (await ensureBtwSession(ctx, pendingMode));
    if (sessionRuntime) {
      const pendingPromptTurns = sessionRuntime.promptQueue;
      const pendingAbort = sessionRuntime.abortPromise;
      const pendingCompaction = sessionRuntime.compactionPromise;
      await pendingPromptTurns;
      await pendingAbort;
      await pendingCompaction;
      if (activeBtwSession !== sessionRuntime) {
        throw new Error("BTW session closed before handoff completed.");
      }
    }

    const thread = sessionRuntime && !sessionRuntime.compacted ? extractBtwHandoffThread(sessionRuntime) : [];
    const resolvedThread = thread.length > 0 ? thread : getPendingThreadForHandoff();

    if (resolvedThread.length === 0) {
      throw new Error("No BTW thread available for handoff.");
    }

    return { sessionRuntime, thread: resolvedThread };
  }

  async function summarizeThread(ctx: ExtensionCommandContext, thread: BtwHandoffExchange[]): Promise<string> {
    const settings = await resolveBtwSettings(ctx, true);
    const model = settings.model;
    if (!model) {
      throw new Error(settings.fallbackReason || "No active model selected.");
    }

    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
    if (!hasUsableModelAuth(ctx, model, auth)) {
      throw new Error(auth.ok ? `No credentials available for ${model.provider}/${model.id}.` : auth.error);
    }

    const modelRuntimeOptions = await createBtwModelRuntimeOptions(ctx, model);
    const agentDir = getAgentDir();
    const providerSources = await readBtwProviderExtensionSources({
      cwd: ctx.cwd,
      agentDir,
      projectTrusted: ctx.isProjectTrusted(),
    });
    // Summaries stay tool-free: provider extensions contribute only their model provider.
    const providerResources = providerSources.length > 0 ? await loadBtwExtensionResources({
      cwd: ctx.cwd,
      agentDir,
      sources: [],
      providerSources,
      parentExtensionPaths: parentExtensionPaths(),
    }) : undefined;

    const sessionOptions: CreateAgentSessionOptions = {
      sessionManager: SessionManager.inMemory(),
      model,
      ...modelRuntimeOptions,
      thinkingLevel: "off",
      tools: [],
      resourceLoader: createBtwResourceLoader(ctx, parentSystemPrompt(ctx), [], [BTW_SUMMARIZE_SYSTEM_PROMPT], providerResources),
    };
    const { session, extensionsResult } = await createAgentSession(sessionOptions);

    try {
      if (providerResources) {
        if (extensionsResult.errors.length > 0) {
          throw new Error(extensionsResult.errors.map((error) => `${error.path}: ${error.error}`).join("\n"));
        }
        await bindChildExtensions(ctx, session);
      }
      await session.prompt(formatThread(thread), { source: "extension" });

      const response = getLastAssistantMessage(session);
      if (!response) {
        throw new Error("BTW summarize finished without a response.");
      }
      if (response.stopReason === "error") {
        throw new Error(explainProviderOwnershipError(response.errorMessage || "Failed to summarize BTW thread."));
      }
      if (response.stopReason === "aborted") {
        throw new Error("BTW summarize aborted.");
      }

      return extractAnswer(response);
    } finally {
      try {
        await session.abort();
      } catch {
        // Ignore abort errors during summarize session shutdown.
      }
      await disposeChildSession(session, !!providerResources);
    }
  }

  function sendThreadToMain(ctx: ExtensionCommandContext, content: string): void {
    if (ctx.isIdle()) {
      pi.sendUserMessage(content);
    } else {
      pi.sendUserMessage(content, { deliverAs: "followUp" });
    }
  }

  pi.registerMessageRenderer(BTW_MESSAGE_TYPE, (message, { expanded }, theme) => {
    const details = message.details as BtwDetails | undefined;
    const content = details
      ? buildBtwMessageContent(details.question, details.answer)
      : typeof message.content === "string"
        ? message.content
        : "[non-text btw message]";

    const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
    box.addChild(new Text(theme.fg("accent", theme.bold("[BTW]")), 0, 0));
    box.addChild(
      new Markdown(content, 0, 0, getMarkdownTheme(), {
        color: (text: string) => theme.fg("customMessageText", text),
      }),
    );

    if (expanded && details) {
      box.addChild(
        new Text(
          theme.fg(
            "dim",
            `model: ${details.provider}/${details.model} (${details.api ?? "openai-responses"}) · thinking: ${details.thinkingLevel}`,
          ),
          0,
          0,
        ),
      );

      if (details.usage) {
        box.addChild(
          new Text(
            theme.fg(
              "dim",
              `tokens: in ${details.usage.input} · out ${details.usage.output} · total ${details.usage.totalTokens}`,
            ),
            0,
            0,
          ),
        );
      }
    }

    return box;
  });

  pi.on("context", async (event) => {
    return {
      messages: event.messages.filter((message) => !isVisibleBtwMessage(message)),
    };
  });

  pi.on("turn_start", (_event, ctx) => {
    lastTurnSystemPrompt = ctx.getSystemPrompt();
  });

  pi.on("session_start", async (_event, ctx) => {
    lastTurnSystemPrompt = undefined;
    await restoreThread(ctx);
  });

  pi.on("session_tree", async (_event, ctx) => {
    await restoreThread(ctx);
  });

  pi.on("session_shutdown", async () => {
    invalidateBtwLifecycle();
    await disposeBtwSession();
    dismissOverlay();
    disposeBtwTranscriptDisplay();
  });

  // Registered with pi so a toggle still fires while the overlay is open but unfocused.
  const shortcutToggles: Record<BtwShortcutAction, { description: string; run: () => void | Promise<void> }> = {
    focus: {
      description: "Toggle BTW overlay focus while leaving it open.",
      run: toggleOverlayFocus,
    },
    width: {
      description: "Toggle the BTW overlay between window and full-width layouts.",
      run: () => {
        if (overlayRuntime && lastUiContext) return toggleOverlayWidth(lastUiContext);
      },
    },
    height: {
      description: "Toggle the BTW overlay between its window and full heights.",
      run: () => {
        if (overlayRuntime && lastUiContext) toggleOverlayHeight(lastUiContext);
      },
    },
  };
  // Iterate the spec list rather than the object keys so registration follows the same order as
  // the conflict priority.
  for (const { action } of BTW_SHORTCUT_TOGGLES) {
    const { description, run } = shortcutToggles[action];
    for (const shortcut of BTW_SHORTCUT_BINDINGS[action]) {
      pi.registerShortcut(shortcut, {
        description,
        handler: async () => {
          await run();
        },
      });
    }
  }

  for (const command of BTW_COMMANDS) {
    pi.registerCommand(command.name, {
      description: command.description,
      handler: async (args, ctx) => {
        await dispatchBtwCommand(command.name === "side" ? "btw" : command.name, args, ctx);
      },
    });
  }

}

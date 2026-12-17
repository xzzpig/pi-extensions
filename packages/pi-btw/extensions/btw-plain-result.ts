import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateHead } from "@earendil-works/pi-coding-agent";

export function formatToolPreview(value: unknown): string {
  if (value === undefined) {
    return "";
  }

  if (typeof value === "string") {
    return value;
  }

  if (value && typeof value === "object") {
    const path = (value as { path?: unknown }).path;
    if (typeof path === "string") {
      return path;
    }
  }

  try {
    const preview = JSON.stringify(value);
    if (!preview || preview === "{}") {
      return "";
    }
    // JSON doubles every real backslash; fold it back. Lossy: a real line break (kept as JSON's \n)
    // then reads like a literal \n.
    const text = preview.replace(/\\\\/g, "\\");
    return text.length > 120 ? `${text.slice(0, 117)}...` : text;
  } catch {
    return "";
  }
}

export function capToolResult(value: unknown): { content: string; truncated: boolean } {
  let content = "";

  if (value && typeof value === "object") {
    const toolValue = value as {
      content?: Array<{ type?: string; text?: string }>;
      error?: unknown;
      message?: unknown;
    };

    if (Array.isArray(toolValue.content)) {
      content = toolValue.content
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text ?? "")
        .join("\n")
        .trim();
    }

    if (!content && typeof toolValue.error === "string") {
      content = toolValue.error;
    }

    if (!content && typeof toolValue.message === "string") {
      content = toolValue.message;
    }
  }

  if (!content) {
    if (typeof value === "string") {
      content = value;
    } else if (value !== undefined) {
      try {
        content = JSON.stringify(value, null, 2);
      } catch {
        content = String(value);
      }
    }
  }

  if (!content) {
    content = "(no tool output)";
  }

  // Built-in tools (read, bash) cap their own output and append a note with the path
  // to the full output; extension and MCP results arrive uncapped. Peel the note first
  // so capping here cannot cut it off.
  const { body, note } = splitMainSessionCapNote(content);
  const cap = truncateHead(body, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
  if (!cap.truncated) {
    return { content, truncated: false };
  }
  // Worded like the main session's note, unlike the fold marker: this text is gone.
  // A first line over the byte cap makes `truncateHead` return nothing; keep a prefix.
  const kept = cap.firstLineExceedsLimit ? headByBytes(body, DEFAULT_MAX_BYTES) : cap.content;
  const shownBytes = cap.firstLineExceedsLimit ? Buffer.byteLength(kept, "utf-8") : cap.outputBytes;
  const ownNote = cap.truncatedBy === "lines"
    ? `[Showing lines 1-${cap.outputLines} of ${cap.totalLines}]`
    : `[Showing ${formatSize(shownBytes)} of ${formatSize(cap.totalBytes)}]`;
  return { content: note ? `${kept}\n${ownNote}\n${note}` : `${kept}\n${ownNote}`, truncated: true };
}

/** The longest prefix of `text` that fits `maxBytes` in UTF-8, cut outside an escape sequence. */
function headByBytes(text: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, "utf-8");
    if (bytes + size > maxBytes) {
      break;
    }
    bytes += size;
    end += char.length;
  }
  return text.slice(0, end).replace(/\x1b(\[[0-9;?]*)?$/u, "");
}

/** The note built-in tools append to output they truncated, plus any status line after it. */
const MAIN_SESSION_CAP_NOTE = /\n+\[(?:Showing|Truncated:)[^\n]*\]\n*[^\n]*\n*$/u;

/** Splits off that note so capping the body cannot cut it off. */
function splitMainSessionCapNote(content: string): { body: string; note: string } {
  const match = MAIN_SESSION_CAP_NOTE.exec(content)?.[0];
  if (!match) {
    return { body: content, note: "" };
  }
  return { body: content.slice(0, -match.length), note: match.replace(/^\n+|\n+$/gu, "") };
}

/** OpenSpec task structure, without any plugin-specific completion policy. */
/**
 * A checkbox list item. The `(?:\s+(.*))?` tail is deliberate: a markdown
 * link (`- [text](url)`) has no whitespace after `]`, so it never parses as a
 * task.
 */
export const CHECKBOX_RE = /^(\s*)[-*]\s+\[([^\]]*)\](?:\s+(.*))?\s*$/;

/** A group heading: `## 1. Setup`, `### 2.3 ...` (any depth). */
const GROUP_HEADING_RE = /^#{1,6}\s+(.*\S)\s*$/;

/** The `X.Y` id prefix openspec writes: `1.1`, `2.3.4`. */
export const ID_PREFIX_RE = /^(\d+(?:\.\d+)*)[.)]?\s+(.*)$/;

/** Explicit verification marker (Chinese or English, colon required). */
const VERIFICATION_MARKER_RE = /(?:验证|Verification|Verify)\s*[:：]/i;

function splitVerification(text: string): {
  title: string;
  verificationContract?: string;
} {
  const match = VERIFICATION_MARKER_RE.exec(text);
  if (!match || match.index === 0) return { title: text.trim() };
  const title = text
    .slice(0, match.index)
    .replace(/[；;]\s*$/, "")
    .trim();
  const contract = text.slice(match.index + match[0].length).trim();
  if (!title || !contract) return { title: text.trim() };
  return { title, verificationContract: contract };
}

export function describeNativeTask(text: string, index: number) {
  const match = ID_PREFIX_RE.exec(text);
  return {
    id: match?.[1] ?? `task-${index + 1}`,
    ...splitVerification((match?.[2] ?? text).trim()),
  };
}

export function parseTaskRows<T extends { id: string }>(
  markdown: string,
  describeTask: (description: string, index: number) => T,
) {
  const tasks: Array<T & { done: boolean; section?: string }> = [];
  let section: string | undefined;
  for (const raw of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const heading = GROUP_HEADING_RE.exec(raw);
    if (heading) {
      section = heading[1]?.trim();
      continue;
    }
    const checkbox = CHECKBOX_RE.exec(raw);
    if (!checkbox) continue;
    const description = (checkbox[3] ?? "").trim();
    if (!description) continue;
    const parsed = describeTask(description, tasks.length);
    tasks.push({
      ...parsed,
      done: checkbox[2]?.trim().toLowerCase() === "x",
      ...(section ? { section } : {}),
    });
  }
  return tasks;
}

export function parseNativeTasksMarkdown(markdown: string) {
  return parseTaskRows(markdown, describeNativeTask);
}

/** Ids of every parsed task, in order; used for duplicate detection. */
export function duplicateTaskIds(tasks: readonly { id: string }[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const task of tasks) {
    if (seen.has(task.id)) duplicates.add(task.id);
    else seen.add(task.id);
  }
  return [...duplicates];
}

/** Preserve task text byte-for-byte except a valid progress checkbox on a numbered task. */
export function normalizeTaskCheckboxesForRevision(markdown: string): string {
  return markdown
    .split("\n")
    .map((line) => {
      const match = CHECKBOX_RE.exec(line);
      if (
        !match ||
        !ID_PREFIX_RE.test(match[3]?.trim() ?? "") ||
        !/^[ \t]*x?[ \t]*$/i.test(match[2] ?? "")
      )
        return line;
      const opening = line.indexOf("[");
      const closing = line.indexOf("]", opening + 1);
      return line.slice(0, opening + 1) + line.slice(closing);
    })
    .join("\n");
}

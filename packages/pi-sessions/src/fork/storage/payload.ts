import type { RawId } from "../lite-session-info.ts";

/** Original live session coordinates, never an address in the archive. */
export interface SessionMetadata {
  readonly origin: string;
  /** Verified logical spelling at capture time; relation evidence only, never an install path. */
  readonly sourceAlias?: string;
  readonly cwd: string;
  readonly id?: RawId;
  readonly parentSession?: string | null;
  readonly name?: string;
  readonly firstEntryId?: string;
  readonly firstMessage?: string;
  readonly messageCount: number;
  readonly created: Date;
  readonly modified: Date;
  readonly archivedAt: Date;
}

/** Reopenable Pi Session JSONL. Size, if known, describes this stream only. */
export interface SessionContent {
  readonly size?: number;
  open(signal?: AbortSignal): AsyncIterable<Uint8Array>;
}

export interface SessionPayload {
  readonly metadata: SessionMetadata;
  readonly content: SessionContent;
  readonly attachments: readonly (SessionContent & { readonly key: string })[];
}

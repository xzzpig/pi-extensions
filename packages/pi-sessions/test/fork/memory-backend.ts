import type {
  ArchiveContext,
  ArchiveDescriptor,
  ArchivedSession,
  ArchivedSessionRef,
  ArchiveQuery,
  PayloadStore,
} from "../../src/fork/storage/backend.ts";
import type {
  SessionContent,
  SessionMetadata,
  SessionPayload,
} from "../../src/fork/storage/payload.ts";

interface RecordBytes {
  metadata: SessionMetadata;
  body: Uint8Array;
  attachments: Map<string, Uint8Array>;
}

async function collect(content: SessionContent, signal?: AbortSignal) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of content.open(signal)) {
    signal?.throwIfAborted();
    chunks.push(chunk.slice());
  }
  return Buffer.concat(chunks);
}

export class MemoryStore implements PayloadStore {
  readonly descriptor: ArchiveDescriptor;
  private versions = new Map<string, number>();
  private records = new Map<
    string,
    RecordBytes & { ref: ArchivedSessionRef }
  >();
  opens = 0;

  constructor(id = "memory", rename = false) {
    this.descriptor = {
      id,
      displayName: id,
      capabilities: {
        rename,
        batchPreview: "deferred",
        deleteScope: "selected-side",
      },
    };
  }

  seed(
    record: RecordBytes,
    key = crypto.randomUUID() as string,
  ): ArchivedSession {
    const next = (this.versions.get(key) ?? 0) + 1;
    this.versions.set(key, next);
    const ref = Object.freeze({
      backendId: this.descriptor.id,
      key,
      revision: String(next),
    });
    this.records.set(key, { ...structuredClone(record), ref });
    return this.describe(ref);
  }

  private checked(ref: ArchivedSessionRef) {
    const current = this.records.get(ref.key);
    if (
      !current ||
      current.ref.backendId !== ref.backendId ||
      current.ref.revision !== ref.revision
    )
      throw new Error("Archive identity changed");
    return current;
  }

  private describe(ref: ArchivedSessionRef): ArchivedSession {
    return {
      ref,
      metadata: structuredClone(this.checked(ref).metadata),
      integrity: "valid",
    };
  }

  async *listSessions({ cwd, signal }: ArchiveQuery = {}) {
    for (const { ref, metadata } of this.records.values()) {
      signal?.throwIfAborted();
      if (cwd === undefined || cwd === metadata.cwd) yield this.describe(ref);
    }
  }

  async getSession(ref: ArchivedSessionRef) {
    return this.describe(ref);
  }

  async findParentCandidates(origins: readonly string[]) {
    const wanted = new Set(
      origins.map((origin) =>
        origin.replaceAll("\\", "/").split("/").slice(-2).join("/"),
      ),
    );
    return [...this.records.values()]
      .filter(
        (r) =>
          wanted.has(r.metadata.origin) ||
          (r.metadata.sourceAlias !== undefined &&
            wanted.has(r.metadata.sourceAlias)),
      )
      .map((r) => this.describe(r.ref));
  }

  async *readSession(ref: ArchivedSessionRef, context: ArchiveContext = {}) {
    context.signal?.throwIfAborted();
    this.opens++;
    yield this.checked(ref).body.slice();
    this.checked(ref);
  }

  async payload(ref: ArchivedSessionRef): Promise<SessionPayload> {
    const record = this.checked(ref);
    return {
      metadata: structuredClone(record.metadata),
      content: { open: (signal) => this.readSession(ref, { signal }) },
      attachments: [...record.attachments.keys()].map((key) => ({
        key,
        open: (signal?: AbortSignal) => this.readAttachment(ref, key, signal),
      })),
    };
  }

  private async *readAttachment(
    ref: ArchivedSessionRef,
    key: string,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    yield this.checked(ref).attachments.get(key)!.slice();
  }

  async checkTarget(metadata: SessionMetadata) {
    this.assertFree(metadata);
  }

  private assertFree(metadata: SessionMetadata) {
    for (const row of this.records.values())
      if (row.metadata.origin === metadata.origin)
        throw new Error("Archive target exists");
  }

  async publish(payload: SessionPayload, { signal }: ArchiveContext = {}) {
    const body = await collect(payload.content, signal);
    const attachments = new Map<string, Uint8Array>();
    for (const item of payload.attachments)
      attachments.set(item.key, await collect(item, signal));
    signal?.throwIfAborted();
    this.assertFree(payload.metadata);
    return this.seed({ metadata: payload.metadata, body, attachments });
  }

  async remove(ref: ArchivedSessionRef) {
    this.checked(ref);
    this.records.delete(ref.key);
  }

  async rename(ref: ArchivedSessionRef, name: string) {
    if (!this.descriptor.capabilities.rename)
      throw new Error("Rename unsupported");
    const row = this.checked(ref);
    // Append Pi's name entry without serializing existing plugin records again.
    const text = Buffer.from(row.body).toString("utf8");
    const last = JSON.parse(text.trimEnd().split("\n").at(-1)!);
    const entry = {
      type: "session_info",
      id: crypto.randomUUID(),
      parentId: last.type === "session" ? null : last.id,
      timestamp: new Date().toISOString(),
      name,
    };
    const suffix = `${text.endsWith("\n") ? "" : "\n"}${JSON.stringify(entry)}\n`;
    const body = Buffer.concat([row.body, Buffer.from(suffix)]);
    return this.seed(
      { ...row, body, metadata: { ...row.metadata, name } },
      ref.key,
    );
  }
}

/** Paths are resolved by the file archive strategy, not by callers of the session API. */
export interface FileOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}
export interface ListOptions extends FileOptions {
  recursive?: boolean;
  filesOnly?: boolean;
  dirsOnly?: boolean;
  noMimeType?: boolean;
}
export interface FileEntry {
  path: string;
  directory: boolean;
  size?: number;
  modified?: string;
  version?: string;
}
export interface ArchiveFileSystem {
  list(path: string, options?: ListOptions): Promise<FileEntry[]>;
  stat(path: string, options?: FileOptions): Promise<FileEntry | undefined>;
  readText(path: string, options?: FileOptions): Promise<string>;
  stream(
    path: string,
    consume: (chunk: Buffer) => void,
    options?: FileOptions,
  ): Promise<void>;
  copyTo(
    source: string,
    destination: string,
    options?: FileOptions & { payload?: boolean },
  ): Promise<void>;
  remove(path: string, options?: FileOptions): Promise<void>;
}

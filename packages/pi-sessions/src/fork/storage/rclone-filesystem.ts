import type { RcloneClient, RcloneLsjsonEntry } from "../rclone/client.ts";
import type {
  ArchiveFileSystem,
  FileEntry,
  FileOptions,
  ListOptions,
} from "./archive-filesystem.ts";

function attributes(raw: RcloneLsjsonEntry, path: string): FileEntry {
  return {
    path,
    directory: raw.IsDir === true,
    size: raw.Size,
    modified: raw.ModTime,
    version: raw.ID,
  };
}

/** Preserve the client's typed errors and its distinct transfer/verification deadlines. */
export class RcloneFileSystem implements ArchiveFileSystem {
  readonly client: RcloneClient;
  constructor(client: RcloneClient) {
    this.client = client;
  }
  async list(path: string, options?: ListOptions) {
    return (await this.client.lsjson(path, options)).map((file) =>
      attributes(file, file.Path ?? file.Name ?? ""),
    );
  }
  async stat(path: string, options?: FileOptions) {
    const file = await this.client.stat(path, options);
    return file && attributes(file, path);
  }
  readText(path: string, options?: FileOptions) {
    return this.client.cat(path, options);
  }
  stream(
    path: string,
    consume: (chunk: Buffer) => void,
    options?: FileOptions,
  ) {
    return this.client.catStream(path, consume, options);
  }
  copyTo(
    source: string,
    destination: string,
    options?: FileOptions & { payload?: boolean },
  ) {
    return this.client.copyto(source, destination, options);
  }
  remove(path: string, options?: FileOptions) {
    return this.client.deletefile(path, options);
  }
}

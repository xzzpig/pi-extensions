import { constants } from "node:fs";
import { copyFile, open, lstat, readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import type {
  ArchiveFileSystem,
  FileEntry,
  FileOptions,
  ListOptions,
} from "./archive-filesystem.ts";

/** Basic I/O only. Live moves use the checked same-device strategy, not copyTo. */
export class LocalFileSystem implements ArchiveFileSystem {
  async stat(
    path: string,
    options: FileOptions = {},
  ): Promise<FileEntry | undefined> {
    options.signal?.throwIfAborted();
    try {
      const entry = await lstat(path);
      if (!entry.isFile() && !entry.isDirectory())
        throw new Error(`Unsafe file type: ${path}`);
      return {
        path,
        directory: entry.isDirectory(),
        size: entry.size,
        modified: entry.mtime.toISOString(),
        version: JSON.stringify([
          entry.dev,
          entry.ino,
          entry.ctimeMs,
          entry.mtimeMs,
          entry.size,
        ]),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }
  async list(path: string, options: ListOptions = {}) {
    const entries: FileEntry[] = [];
    const visit = async (prefix: string) => {
      options.signal?.throwIfAborted();
      for (const file of await readdir(join(path, prefix), {
        withFileTypes: true,
      })) {
        if (!file.isFile() && !file.isDirectory()) continue;
        const key = join(prefix, file.name);
        const directory = file.isDirectory();
        if (!(directory ? options.filesOnly : options.dirsOnly))
          entries.push({ path: key, directory });
        if (directory && options.recursive) await visit(key);
      }
    };
    await visit("");
    return entries;
  }
  readText(path: string, { signal }: FileOptions = {}) {
    return readFile(path, {
      encoding: "utf8",
      signal,
      flag: constants.O_RDONLY | constants.O_NOFOLLOW,
    });
  }
  async stream(
    path: string,
    consume: (chunk: Buffer) => void,
    { signal }: FileOptions = {},
  ) {
    signal?.throwIfAborted();
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      for await (const chunk of handle.createReadStream({ signal }))
        consume(chunk);
    } finally {
      await handle.close();
    }
  }
  copyTo(
    source: string,
    destination: string,
    options: FileOptions & { payload?: boolean } = {},
  ) {
    options.signal?.throwIfAborted();
    return copyFile(source, destination, constants.COPYFILE_EXCL);
  }
  remove(path: string, options: FileOptions = {}) {
    options.signal?.throwIfAborted();
    return unlink(path);
  }
}

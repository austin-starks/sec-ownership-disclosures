import { promises as fs } from "fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "path";

import type { DataStore, PutOptions, StoredObject } from "../ports";

const STAGE_PREFIX = ".sec-upload-";
const STAGE_OWNER = ".sec-stage-owner";

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

/**
 * A `DataStore` on the local filesystem, for dry runs, tests, and laptop
 * proofs. Keys map to paths under `root` (rejecting escapes); production
 * rounds use the S3-compatible store server-side. Receipt semantics are
 * identical, so a round proven here behaves the same there.
 */
export class FileDataStore implements DataStore {
  private readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  private pathFor(key: string): string {
    if (!key || key.startsWith("/") || key.includes("\\") || key.includes("\0")) {
      throw new Error(`refusing escaped key ${JSON.stringify(key)}`);
    }
    const segments = key.split("/");
    if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
      throw new Error(`refusing escaped key ${JSON.stringify(key)}`);
    }
    const target = resolve(this.root, key);
    const rel = relative(this.root, target);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error(`refusing escaped key ${JSON.stringify(key)}`);
    }
    return target;
  }

  async get(key: string): Promise<Buffer> {
    try {
      return await fs.readFile(this.pathFor(key));
    } catch (error) {
      throw new Error(`missing ${key}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async put(key: string, body: Buffer, _options?: PutOptions): Promise<void> {
    await this.publish(key, body, true);
  }

  async putIfAbsent(key: string, body: Buffer, _options?: PutOptions): Promise<boolean> {
    return this.publish(key, body, false);
  }

  private async publish(key: string, body: Buffer, overwrite: boolean): Promise<boolean> {
    const path = this.pathFor(key);
    await fs.mkdir(dirname(path), { recursive: true });
    const directory = await fs.mkdtemp(join(dirname(path), STAGE_PREFIX));
    const staged = join(directory, "body");
    const owner = join(directory, STAGE_OWNER);
    try {
      // A key can create ordinary files and directories, never a junction.
      // Mark the empty folder before writing bytes so independent readers can
      // distinguish staging from legitimate legacy keys with the same prefix.
      await fs.symlink(directory, owner, "junction");
      const handle = await fs.open(staged, "wx");
      try {
        await handle.writeFile(body);
      } finally {
        await handle.close();
      }
      if (overwrite) {
        await fs.rename(staged, path);
        return true;
      }
      try {
        await fs.link(staged, path);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (!(await fs.readFile(path)).equals(body)) throw new Error(`conflicting body for ${key}`);
        return false;
      }
    } finally {
      await fs.rm(staged, { force: true });
      await fs.rm(owner, { force: true });
      await fs.rmdir(directory);
    }
  }

  async list(prefix: string, limit?: number): Promise<StoredObject[]> {
    const found: StoredObject[] = [];
    const walk = async (dir: string, rel: string): Promise<void> => {
      if (limit !== undefined && found.length >= limit) return;
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
        if (isMissing(error)) return [];
        throw error;
      });
      if (basename(dir).startsWith(STAGE_PREFIX) &&
        entries.some((entry) => entry.name === STAGE_OWNER && entry.isSymbolicLink())) {
        const locations = await Promise.all([fs.realpath(dir), fs.realpath(join(dir, STAGE_OWNER))])
          .catch((error: unknown) => {
            if (isMissing(error)) return null;
            throw error;
          });
        if (locations && locations[0] === locations[1]) return;
      }
      for (const entry of entries) {
        const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          await walk(join(dir, entry.name), entryRel);
        } else if (entryRel.startsWith(prefix)) {
          const stat = await fs.stat(join(dir, entry.name)).catch((error: unknown) => {
            if (isMissing(error)) return null;
            throw error;
          });
          if (!stat) continue;
          found.push({ key: entryRel, size: stat.size, lastModified: stat.mtime });
        }
        if (limit !== undefined && found.length >= limit) return;
      }
    };
    await walk(this.root, "");
    return found;
  }

  async head(key: string): Promise<StoredObject | null> {
    try {
      const stat = await fs.stat(this.pathFor(key));
      return { key, size: stat.size, lastModified: stat.mtime };
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return null;
      throw error;
    }
  }

  async exists(key: string): Promise<boolean> {
    return (await this.head(key)) !== null;
  }

  async delete(key: string): Promise<void> {
    await fs.rm(this.pathFor(key), { force: true });
  }
}

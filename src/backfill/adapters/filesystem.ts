import { promises as fs } from "fs";
import { randomUUID } from "crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "path";

import type { DataStore, PutOptions, StoredObject } from "../ports";

const stagingName = /^\.sec-upload-[0-9a-f-]{36}\.partial$/;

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
    const staged = join(dirname(path), `.sec-upload-${randomUUID()}.partial`);
    const handle = await fs.open(staged, "wx");
    try {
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
    }
  }

  async list(prefix: string, limit?: number): Promise<StoredObject[]> {
    const found: StoredObject[] = [];
    const walk = async (dir: string, rel: string): Promise<void> => {
      if (limit !== undefined && found.length >= limit) return;
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (stagingName.test(entry.name)) continue;
        const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          await walk(join(dir, entry.name), entryRel);
        } else if (entryRel.startsWith(prefix)) {
          const stat = await fs.stat(join(dir, entry.name));
          found.push({ key: entryRel, size: stat.size, lastModified: stat.mtime });
        }
        if (limit !== undefined && found.length >= limit) return;
      }
    };
    try {
      await walk(this.root, "");
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return [];
      throw error;
    }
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

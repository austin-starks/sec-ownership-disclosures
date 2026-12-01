import { promises as fs } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FileDataStore } from "./filesystem";

describe("FileDataStore", () => {
  it("rejects path escapes, backslashes, and dot segments in keys", async () => {
    const root = await mkdtemp(join(tmpdir(), "sec-fs-store-"));
    const store = new FileDataStore(root);

    for (const badKey of [
      "",
      "/abs/path",
      "../escape.txt",
      "a/../../escape.txt",
      "a\\b.txt",
      "a/./b.txt",
      "a//b.txt",
    ]) {
      await expect(store.put(badKey, Buffer.from("x"))).rejects.toThrow(/refusing escaped key/);
    }
  });

  it("lists valid staging lookalikes consistently while another client is still writing", async () => {
    const root = await mkdtemp(join(tmpdir(), "sec-fs-list-"));
    const writer = new FileDataStore(root);
    const reader = new FileDataStore(root);
    const lookalike = ".sec-upload-12345678-1234-4321-a456-426614174000.partial";
    const keys = [lookalike, `archive/${lookalike}/.sec-stage-owner`, `archive/${lookalike}/item.zip`];
    const body = Buffer.from("completed bytes");
    try {
      for (const key of keys) await writer.put(key, body);
      // Pause a real transfer after the first byte reaches the staging handle.
      let firstByteWritten!: () => void;
      let finishWrite!: () => void;
      const started = new Promise<void>((resolve) => { firstByteWritten = resolve; });
      const resume = new Promise<void>((resolve) => { finishWrite = resolve; });
      const open = fs.open.bind(fs);
      const spy = jest.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
        const handle = await open(...args);
        const write = handle.writeFile.bind(handle);
        jest.spyOn(handle, "writeFile").mockImplementationOnce(async () => {
          await write(body.subarray(0, 1));
          firstByteWritten();
          await resume;
          await write(body.subarray(1));
        });
        return handle;
      });
      const pending = writer.putIfAbsent("archive/new.zip", body);
      try {
        await Promise.race([started, pending.then(() => { throw new Error("writer skipped the staging barrier"); })]);
        expect((await reader.list("")).map(({ key }) => key).sort()).toEqual(keys);
        expect(await reader.exists("archive/new.zip")).toBe(false);
      } finally {
        finishWrite();
        spy.mockRestore();
        await pending;
      }
      expect(await reader.get("archive/new.zip")).toEqual(body);
      expect((await reader.list("archive/")).map(({ key }) => key).sort()).toEqual([...keys.slice(1), "archive/new.zip"]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("writes atomically in putIfAbsent, handles concurrent callers, and rejects conflicting bodies", async () => {
    const root = await mkdtemp(join(tmpdir(), "sec-fs-put-if-absent-"));
    const store = new FileDataStore(root);
    const body = Buffer.alloc(16 * 1024 * 1024, 42);

    const results = await Promise.all([
      store.putIfAbsent("raw/item.bin", body),
      store.putIfAbsent("raw/item.bin", body),
      store.putIfAbsent("raw/item.bin", body),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.filter((created) => !created)).toHaveLength(2);
    expect((await store.get("raw/item.bin")).equals(body)).toBe(true);
    expect((await store.list("")).map((object) => object.key)).toEqual(["raw/item.bin"]);

    await expect(
      store.putIfAbsent("raw/item.bin", Buffer.from("different-payload")),
    ).rejects.toThrow(/conflicting body/);
  });
});

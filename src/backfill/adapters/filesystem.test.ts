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

import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, stat, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import {
  downloadSecOwnershipDataset,
  parseSecOwnershipDatasetSnapshot,
  selectDatasetFiles,
} from "./download";
import {
  estimateSecOwnershipSqliteBytes,
  materializeSecOwnershipSqlite,
  planParquetRowSlices,
  secOwnershipSqlitePlan,
  type DatasetSqlitePlan,
} from "./sqlite";

const TRANSACTIONS = [
  {
    accession: "0001",
    rowKind: "nonderiv",
    rowSk: "1",
    issuerCik: "320193",
    issuerTicker: "AAPL",
    availableAt: "2024-02-02T21:00:00.000Z",
    transactionCode: "P",
    shares: 1000,
  },
  {
    accession: "0002",
    rowKind: "nonderiv",
    rowSk: "1",
    issuerCik: "320193",
    issuerTicker: "AAPL",
    availableAt: "2024-03-04T21:00:00.000Z",
    transactionCode: "S",
    shares: 500,
  },
];

function snapshotFor(body: Buffer, rowCount: number = TRANSACTIONS.length) {
  return {
    schemaVersion: 1,
    dataset: "austin-starks/sec-ownership-disclosures",
    generatedAt: "2026-09-23T00:00:00.000Z",
    totals: { insider_transactions: rowCount },
    tables: {
      insider_transactions: {
        rows: rowCount,
        years: [2024],
        manifests: [
          {
            year: 2024,
            files: [
              {
                publicPath: "data/insider_transactions/2024.parquet",
                size: body.byteLength,
                sha256: createHash("sha256").update(body).digest("hex"),
              },
            ],
          },
        ],
      },
    },
  };
}

function fetcherFor(snapshot: unknown, body: Buffer) {
  return async (url: string) => {
    const payload = url.endsWith("snapshot.json") ? Buffer.from(JSON.stringify(snapshot)) : body;
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      text: async () => payload.toString("utf8"),
      arrayBuffer: async (): Promise<ArrayBuffer> =>
        payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength) as ArrayBuffer,
    };
  };
}

describe("downloadSecOwnershipDataset", () => {
  it("verifies each file against the snapshot digest and reuses a good one", async () => {
    const destination = await mkdtemp(join(tmpdir(), "sec-dataset-"));
    const body = Buffer.from("parquet-bytes");
    const snapshot = snapshotFor(body);

    const first = await downloadSecOwnershipDataset({
      destination,
      fetcher: fetcherFor(snapshot, body),
    });
    expect(first.downloadedFiles).toBe(1);
    expect(first.reusedFiles).toBe(0);
    expect(await readFile(join(destination, "data/insider_transactions/2024.parquet"))).toEqual(body);

    // Second run over the same directory: nothing is fetched again.
    const second = await downloadSecOwnershipDataset({
      destination,
      fetcher: fetcherFor(snapshot, body),
    });
    expect(second.downloadedFiles).toBe(0);
    expect(second.reusedFiles).toBe(1);
  });

  it("refuses a file whose bytes do not match the digest", async () => {
    const destination = await mkdtemp(join(tmpdir(), "sec-dataset-"));
    const snapshot = snapshotFor(Buffer.from("the-bytes-the-snapshot-describes"));
    await expect(
      downloadSecOwnershipDataset({
        destination,
        fetcher: fetcherFor(snapshot, Buffer.from("something-else-entirely")),
      })
    ).rejects.toThrow(/does not match the snapshot/);
  });

  it("refuses a snapshot path that would escape the destination", () => {
    const escaping = {
      ...snapshotFor(Buffer.from("x")),
      tables: {
        insider_transactions: {
          rows: 1,
          years: [2024],
          manifests: [
            {
              year: 2024,
              files: [{ publicPath: "../../etc/passwd", size: 1, sha256: "a".repeat(64) }],
            },
          ],
        },
      },
    };
    expect(() => parseSecOwnershipDatasetSnapshot(escaping)).toThrow(/not a safe dataset path/);
  });

  it("refuses a table it does not know", () => {
    const rogue = { ...snapshotFor(Buffer.from("x")), tables: { arbitrary_table: { rows: 0, years: [], manifests: [] } } };
    expect(() => parseSecOwnershipDatasetSnapshot(rogue)).toThrow(/unknown table/);
  });

  it("retries transient 429, 5xx, and network errors and succeeds", async () => {
    const destination = await mkdtemp(join(tmpdir(), "sec-dataset-retry-"));
    const body = Buffer.from("parquet-bytes");
    const snapshot = snapshotFor(body);
    let snapshotAttempts = 0;
    let fileAttempts = 0;

    const result = await downloadSecOwnershipDataset({
      destination,
      retries: 3,
      retryDelayMs: 1,
      fetcher: async (url) => {
        if (url.endsWith("snapshot.json")) {
          snapshotAttempts += 1;
          if (snapshotAttempts === 1) {
            return {
              ok: false,
              status: 503,
              statusText: "Service Unavailable",
              text: async () => "busy",
              arrayBuffer: async () => new ArrayBuffer(0),
            };
          }
          const payload = Buffer.from(JSON.stringify(snapshot));
          return {
            ok: true,
            status: 200,
            statusText: "OK",
            text: async () => payload.toString("utf8"),
            arrayBuffer: async () =>
              payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength) as ArrayBuffer,
          };
        }

        fileAttempts += 1;
        if (fileAttempts === 1) throw new Error("ECONNRESET");
        if (fileAttempts === 2) {
          return {
            ok: false,
            status: 429,
            statusText: "Too Many Requests",
            text: async () => "rate limited",
            arrayBuffer: async () => new ArrayBuffer(0),
          };
        }
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          text: async () => body.toString("utf8"),
          arrayBuffer: async () =>
            body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer,
        };
      },
    });

    expect(snapshotAttempts).toBe(2);
    expect(fileAttempts).toBe(3);
    expect(result.downloadedFiles).toBe(1);
    expect(await readFile(join(destination, "data/insider_transactions/2024.parquet"))).toEqual(body);
  });

  it("does not retry 404 responses on snapshot or parquet files", async () => {
    const destination = await mkdtemp(join(tmpdir(), "sec-dataset-404-"));
    let snapshotCalls = 0;
    await expect(
      downloadSecOwnershipDataset({
        destination,
        retries: 3,
        retryDelayMs: 1,
        fetcher: async () => {
          snapshotCalls += 1;
          return {
            ok: false,
            status: 404,
            statusText: "Not Found",
            text: async () => "",
            arrayBuffer: async () => new ArrayBuffer(0),
          };
        },
      }),
    ).rejects.toThrow(/HTTP 404/);
    expect(snapshotCalls).toBe(1);

    const body = Buffer.from("parquet-bytes");
    const snapshot = snapshotFor(body);
    let fileCalls = 0;
    await expect(
      downloadSecOwnershipDataset({
        destination,
        retries: 3,
        retryDelayMs: 1,
        fetcher: async (url) => {
          if (url.endsWith("snapshot.json")) {
            const payload = Buffer.from(JSON.stringify(snapshot));
            return {
              ok: true,
              status: 200,
              statusText: "OK",
              text: async () => payload.toString("utf8"),
              arrayBuffer: async () =>
                payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength) as ArrayBuffer,
            };
          }
          fileCalls += 1;
          return {
            ok: false,
            status: 404,
            statusText: "Not Found",
            text: async () => "",
            arrayBuffer: async () => new ArrayBuffer(0),
          };
        },
      }),
    ).rejects.toThrow(/HTTP 404/);
    expect(fileCalls).toBe(1);
  });

  it("times out and aborts hanging requests", async () => {
    const destination = await mkdtemp(join(tmpdir(), "sec-dataset-timeout-"));
    const signals: AbortSignal[] = [];
    await expect(
      downloadSecOwnershipDataset({
        destination,
        timeoutMs: 20,
        retries: 1,
        retryDelayMs: 1,
        fetcher: async (_url, init) => {
          if (init?.signal) signals.push(init.signal);
          return new Promise(() => undefined);
        },
      }),
    ).rejects.toThrow(/timed out/);
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  it("allows a slow, steadily progressing streamed body exceeding timeoutMs to finish", async () => {
    const destination = await mkdtemp(join(tmpdir(), "sec-dataset-slow-stream-"));
    const chunks = [
      Buffer.from("chunk-1-"),
      Buffer.from("chunk-2-"),
      Buffer.from("chunk-3-"),
      Buffer.from("chunk-4-"),
      Buffer.from("chunk-5"),
    ];
    const fullBody = Buffer.concat(chunks);
    const snapshot = snapshotFor(fullBody);
    const snapshotPayload = Buffer.from(JSON.stringify(snapshot));

    const result = await downloadSecOwnershipDataset({
      destination,
      timeoutMs: 40,
      retries: 0,
      retryDelayMs: 1,
      fetcher: async (url) => {
        if (url.endsWith("snapshot.json")) {
          return {
            ok: true,
            status: 200,
            statusText: "OK",
            text: async () => snapshotPayload.toString("utf8"),
            arrayBuffer: async () =>
              snapshotPayload.buffer.slice(
                snapshotPayload.byteOffset,
                snapshotPayload.byteOffset + snapshotPayload.byteLength,
              ) as ArrayBuffer,
          };
        }
        // Emits 5 chunks 15ms apart (~75ms total > 40ms timeoutMs).
        let index = 0;
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (index >= chunks.length) {
              controller.close();
              return;
            }
            await new Promise((resolveDelay) => setTimeout(resolveDelay, 15));
            controller.enqueue(new Uint8Array(chunks[index]!));
            index += 1;
          },
        });
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          body,
          text: async () => {
            throw new Error("should stream via body.getReader()");
          },
          arrayBuffer: async () => {
            throw new Error("should stream via body.getReader()");
          },
        };
      },
    });

    expect(result.downloadedFiles).toBe(1);
    expect(await readFile(join(destination, "data/insider_transactions/2024.parquet"))).toEqual(fullBody);
  });

  it("times out and aborts a stream that stalls mid-download", async () => {
    const destination = await mkdtemp(join(tmpdir(), "sec-dataset-stalled-stream-"));
    const fullBody = Buffer.from("never-finishes");
    const snapshot = snapshotFor(fullBody);
    const snapshotPayload = Buffer.from(JSON.stringify(snapshot));
    const fileSignals: AbortSignal[] = [];

    await expect(
      downloadSecOwnershipDataset({
        destination,
        timeoutMs: 30,
        retries: 1,
        retryDelayMs: 1,
        fetcher: async (url, init) => {
          if (url.endsWith("snapshot.json")) {
            return {
              ok: true,
              status: 200,
              statusText: "OK",
              text: async () => snapshotPayload.toString("utf8"),
              arrayBuffer: async () =>
                snapshotPayload.buffer.slice(
                  snapshotPayload.byteOffset,
                  snapshotPayload.byteOffset + snapshotPayload.byteLength,
                ) as ArrayBuffer,
            };
          }
          if (init?.signal) fileSignals.push(init.signal);
          let sentFirst = false;
          const body = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (!sentFirst) {
                sentFirst = true;
                controller.enqueue(new Uint8Array(Buffer.from("partial")));
                return;
              }
              return new Promise(() => undefined);
            },
          });
          return {
            ok: true,
            status: 200,
            statusText: "OK",
            body,
            text: async () => "",
            arrayBuffer: async () => new ArrayBuffer(0),
          };
        },
      }),
    ).rejects.toThrow(/stalled/);

    expect(fileSignals).toHaveLength(2);
    expect(fileSignals.every((signal) => signal.aborted)).toBe(true);
  });

  it("refuses a streamed download whose length exceeds the snapshot's declared size without retrying", async () => {
    const destination = await mkdtemp(join(tmpdir(), "sec-dataset-size-"));
    const expected = Buffer.from("short");
    const snapshot = snapshotFor(expected);
    const snapshotPayload = Buffer.from(JSON.stringify(snapshot));
    let fileAttempts = 0;

    await expect(
      downloadSecOwnershipDataset({
        destination,
        retries: 3,
        retryDelayMs: 1,
        fetcher: async (url) => {
          if (url.endsWith("snapshot.json")) {
            return {
              ok: true,
              status: 200,
              statusText: "OK",
              text: async () => snapshotPayload.toString("utf8"),
              arrayBuffer: async () =>
                snapshotPayload.buffer.slice(
                  snapshotPayload.byteOffset,
                  snapshotPayload.byteOffset + snapshotPayload.byteLength,
                ) as ArrayBuffer,
            };
          }
          fileAttempts += 1;
          const oversized = Buffer.from("much-longer-than-declared");
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(oversized));
              controller.close();
            },
          });
          return {
            ok: true,
            status: 200,
            statusText: "OK",
            body,
            text: async () => "",
            arrayBuffer: async () => new ArrayBuffer(0),
          };
        },
      }),
    ).rejects.toThrow(/does not match the snapshot/);

    expect(fileAttempts).toBe(1);
    const dirEntries = await readdir(join(destination, "data/insider_transactions"));
    expect(dirEntries).toEqual([]);
  });

  it("writes snapshot.json atomically and leaves no .partial temp files behind", async () => {
    const destination = await mkdtemp(join(tmpdir(), "sec-dataset-atomic-"));
    const body = Buffer.from("parquet-bytes");
    const snapshot = snapshotFor(body);

    await downloadSecOwnershipDataset({
      destination,
      fetcher: fetcherFor(snapshot, body),
    });

    const rootEntries = await readdir(destination);
    expect(rootEntries.some((entry) => entry.includes(".partial"))).toBe(false);
    expect(JSON.parse(await readFile(join(destination, "snapshot.json"), "utf8"))).toEqual(snapshot);

    const dataEntries = await readdir(join(destination, "data/insider_transactions"));
    expect(dataEntries).toEqual(["2024.parquet"]);
  });

  it("validates retries as a non-negative integer", async () => {
    const destination = await mkdtemp(join(tmpdir(), "sec-dataset-bad-retries-"));
    const body = Buffer.from("parquet-bytes");
    const snapshot = snapshotFor(body);

    for (const badRetries of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        downloadSecOwnershipDataset({
          destination,
          retries: badRetries,
          fetcher: fetcherFor(snapshot, body),
        }),
      ).rejects.toThrow(/retries/i);
    }
  });

  it("verifies snapshot.dataset matches PUBLIC_SEC_OWNERSHIP_DATASET", async () => {
    const destination = await mkdtemp(join(tmpdir(), "sec-dataset-wrong-name-"));
    const body = Buffer.from("parquet-bytes");
    const wrongDatasetSnapshot = {
      ...snapshotFor(body),
      dataset: "someone-else/other-dataset",
    };

    await expect(
      downloadSecOwnershipDataset({
        destination,
        fetcher: fetcherFor(wrongDatasetSnapshot, body),
      }),
    ).rejects.toThrow(/dataset/i);
  });

  it("caps retry backoff delay with jitter even at high retry counts", async () => {
    const destination = await mkdtemp(join(tmpdir(), "sec-dataset-backoff-cap-"));
    const body = Buffer.from("parquet-bytes");
    const snapshot = snapshotFor(body);
    const delays: number[] = [];
    const originalSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = jest
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        if (typeof ms === "number" && ms > 0 && ms < 120_000) {
          delays.push(ms);
          return originalSetTimeout(fn, 0, ...args);
        }
        return originalSetTimeout(fn, ms, ...args);
      }) as typeof setTimeout);

    try {
      let attempts = 0;
      await downloadSecOwnershipDataset({
        destination,
        retries: 10,
        retryDelayMs: 1_000,
        fetcher: async (url) => {
          if (url.endsWith("snapshot.json")) {
            attempts += 1;
            if (attempts <= 8) {
              return {
                ok: false,
                status: 503,
                statusText: "Busy",
                text: async () => "busy",
                arrayBuffer: async () => new ArrayBuffer(0),
              };
            }
          }
          return fetcherFor(snapshot, body)(url);
        },
      });
    } finally {
      setTimeoutSpy.mockRestore();
    }

    expect(delays).toHaveLength(8);
    // Exponential delay 1000 * 2^7 = 128_000 would far exceed the 30_000 cap if uncapped.
    expect(Math.max(...delays)).toBeLessThanOrEqual(30_000);
    expect(Math.max(...delays)).toBeGreaterThanOrEqual(15_000);
  });

  it("streams shards directly to a temp file on disk and atomically renames after SHA-256 verification", async () => {
    const destination = await mkdtemp(join(tmpdir(), "sec-dataset-stream-disk-"));
    const chunks = [
      Buffer.from("shard-part-1-"),
      Buffer.from("shard-part-2-"),
      Buffer.from("shard-part-3"),
    ];
    const fullBody = Buffer.concat(chunks);
    const snapshot = snapshotFor(fullBody);
    const snapshotPayload = Buffer.from(JSON.stringify(snapshot));
    let sawPartialDuringStream = false;

    const result = await downloadSecOwnershipDataset({
      destination,
      fetcher: async (url) => {
        if (url.endsWith("snapshot.json")) {
          return {
            ok: true,
            status: 200,
            statusText: "OK",
            text: async () => snapshotPayload.toString("utf8"),
            arrayBuffer: async () =>
              snapshotPayload.buffer.slice(
                snapshotPayload.byteOffset,
                snapshotPayload.byteOffset + snapshotPayload.byteLength,
              ) as ArrayBuffer,
          };
        }
        let index = 0;
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (index === 2) {
              // By chunk 3, earlier chunks have already been flushed to the temp file on disk.
              const entries = await readdir(join(destination, "data/insider_transactions"));
              sawPartialDuringStream = entries.some((entry) => entry.includes(".partial-"));
            }
            if (index >= chunks.length) {
              controller.close();
              return;
            }
            controller.enqueue(new Uint8Array(chunks[index]!));
            index += 1;
          },
        });
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          body,
          text: async () => {
            throw new Error("should stream");
          },
          arrayBuffer: async () => {
            throw new Error("should stream");
          },
        };
      },
    });

    expect(sawPartialDuringStream).toBe(true);
    expect(result.downloadedFiles).toBe(1);
    expect(result.bytes).toBe(fullBody.byteLength);
    expect(await readdir(join(destination, "data/insider_transactions"))).toEqual(["2024.parquet"]);
    expect(await readFile(join(destination, "data/insider_transactions/2024.parquet"))).toEqual(fullBody);
  });

  it("rejects streamed SHA-256 and truncated-size mismatches without retrying or leaving partial files", async () => {
    const destination = await mkdtemp(join(tmpdir(), "sec-dataset-stream-sha-"));
    const expected = Buffer.from("expected-content");
    const snapshot = snapshotFor(expected);
    const snapshotPayload = Buffer.from(JSON.stringify(snapshot));
    let attempts = 0;

    await expect(
      downloadSecOwnershipDataset({
        destination,
        retries: 3,
        retryDelayMs: 1,
        fetcher: async (url) => {
          if (url.endsWith("snapshot.json")) {
            return {
              ok: true,
              status: 200,
              statusText: "OK",
              text: async () => snapshotPayload.toString("utf8"),
              arrayBuffer: async () =>
                snapshotPayload.buffer.slice(
                  snapshotPayload.byteOffset,
                  snapshotPayload.byteOffset + snapshotPayload.byteLength,
                ) as ArrayBuffer,
            };
          }
          attempts += 1;
          // Exact same byte length, different bytes -> triggers incremental SHA-256 mismatch.
          const tampered = Buffer.from("tampered-content");
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(tampered.subarray(0, 8)));
              controller.enqueue(new Uint8Array(tampered.subarray(8)));
              controller.close();
            },
          });
          return {
            ok: true,
            status: 200,
            statusText: "OK",
            body,
            text: async () => "",
            arrayBuffer: async () => new ArrayBuffer(0),
          };
        },
      }),
    ).rejects.toThrow(/sha256 .* does not match the snapshot/);

    expect(attempts).toBe(1);
    expect(await readdir(join(destination, "data/insider_transactions"))).toEqual([]);

    // Also reject a stream shorter than the snapshot's declared size.
    let truncatedAttempts = 0;
    await expect(
      downloadSecOwnershipDataset({
        destination,
        retries: 3,
        retryDelayMs: 1,
        fetcher: async (url) => {
          if (url.endsWith("snapshot.json")) {
            return {
              ok: true,
              status: 200,
              statusText: "OK",
              text: async () => snapshotPayload.toString("utf8"),
              arrayBuffer: async () =>
                snapshotPayload.buffer.slice(
                  snapshotPayload.byteOffset,
                  snapshotPayload.byteOffset + snapshotPayload.byteLength,
                ) as ArrayBuffer,
            };
          }
          truncatedAttempts += 1;
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(Buffer.from("short")));
              controller.close();
            },
          });
          return {
            ok: true,
            status: 200,
            statusText: "OK",
            body,
            text: async () => "",
            arrayBuffer: async () => new ArrayBuffer(0),
          };
        },
      }),
    ).rejects.toThrow(/size 5 does not match the snapshot's 16/);

    expect(truncatedAttempts).toBe(1);
    expect(await readdir(join(destination, "data/insider_transactions"))).toEqual([]);
  });

  it("honors Retry-After headers (seconds and HTTP-date) on HTTP 429 and 503 and ignores malformed numeric values", async () => {
    const destination = await mkdtemp(join(tmpdir(), "sec-dataset-retry-after-"));
    const body = Buffer.from("parquet-bytes");
    const snapshot = snapshotFor(body);
    const delays: number[] = [];
    const originalSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = jest
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        if (typeof ms === "number" && ms > 0 && ms < 120_000) {
          delays.push(ms);
          return originalSetTimeout(fn, 0, ...args);
        }
        return originalSetTimeout(fn, ms, ...args);
      }) as typeof setTimeout);

    try {
      let fileAttempts = 0;
      await downloadSecOwnershipDataset({
        destination,
        retries: 5,
        retryDelayMs: 10,
        fetcher: async (url) => {
          if (url.endsWith("snapshot.json")) {
            return fetcherFor(snapshot, body)(url);
          }
          fileAttempts += 1;
          if (fileAttempts === 1) {
            return {
              ok: false,
              status: 429,
              statusText: "Too Many Requests",
              headers: new Headers({ "Retry-After": "4" }),
              text: async () => "rate limited",
              arrayBuffer: async () => new ArrayBuffer(0),
            };
          }
          if (fileAttempts === 2) {
            const futureDate = new Date(Date.now() + 6_000).toUTCString();
            return {
              ok: false,
              status: 503,
              statusText: "Service Unavailable",
              headers: new Headers({ "Retry-After": futureDate }),
              text: async () => "busy",
              arrayBuffer: async () => new ArrayBuffer(0),
            };
          }
          if (fileAttempts === 3) {
            // Malformed negative value must be ignored (fall back to small backoff, not Date.parse).
            return {
              ok: false,
              status: 429,
              statusText: "Too Many Requests",
              headers: new Headers({ "Retry-After": "-5" }),
              text: async () => "bad header",
              arrayBuffer: async () => new ArrayBuffer(0),
            };
          }
          if (fileAttempts === 4) {
            // Large Retry-After must be capped consistently at MAX_RETRY_DELAY_MS (30_000ms).
            return {
              ok: false,
              status: 503,
              statusText: "Service Unavailable",
              headers: new Headers({ "Retry-After": "120" }),
              text: async () => "long pause",
              arrayBuffer: async () => new ArrayBuffer(0),
            };
          }
          return fetcherFor(snapshot, body)(url);
        },
      });
    } finally {
      setTimeoutSpy.mockRestore();
    }

    expect(delays).toHaveLength(4);
    expect(delays[0]).toBe(4_000);
    expect(delays[1]).toBeGreaterThanOrEqual(4_000);
    expect(delays[1]).toBeLessThanOrEqual(7_000);
    // Attempt 2 backoff with retryDelayMs=10 is 10 * 2^2 = 40ms (jittered 30..40ms).
    expect(delays[2]).toBeLessThanOrEqual(40);
    // Large Retry-After (120s) is capped at MAX_RETRY_DELAY_MS (30s).
    expect(delays[3]).toBe(30_000);
  });

  it("cleans up partial files promptly even if a stalled reader hangs on cancel() and throws on releaseLock()", async () => {
    const destination = await mkdtemp(join(tmpdir(), "sec-dataset-cancel-hang-"));
    const body = Buffer.from("expected-payload");
    const snapshot = snapshotFor(body);
    const snapshotPayload = Buffer.from(JSON.stringify(snapshot));

    await expect(
      downloadSecOwnershipDataset({
        destination,
        timeoutMs: 25,
        retries: 0,
        fetcher: async (url) => {
          if (url.endsWith("snapshot.json")) {
            return {
              ok: true,
              status: 200,
              statusText: "OK",
              text: async () => snapshotPayload.toString("utf8"),
              arrayBuffer: async () =>
                snapshotPayload.buffer.slice(
                  snapshotPayload.byteOffset,
                  snapshotPayload.byteOffset + snapshotPayload.byteLength,
                ) as ArrayBuffer,
            };
          }
          let sentFirst = false;
          return {
            ok: true,
            status: 200,
            statusText: "OK",
            body: {
              getReader: () => ({
                read: async () => {
                  if (!sentFirst) {
                    sentFirst = true;
                    return { done: false, value: new Uint8Array(Buffer.from("part")) };
                  }
                  return new Promise(() => undefined);
                },
                cancel: () => new Promise(() => undefined),
                releaseLock: () => {
                  throw new Error("lock already broken");
                },
              }),
            },
            text: async () => "",
            arrayBuffer: async () => new ArrayBuffer(0),
          };
        },
      }),
    ).rejects.toThrow(/stalled/);

    expect(await readdir(join(destination, "data/insider_transactions"))).toEqual([]);
  });
});

describe("materializeSecOwnershipSqlite", () => {
  it("builds a database that answers the question the dataset exists for", async () => {
    const datasetDirectory = await mkdtemp(join(tmpdir(), "sec-sqlite-"));
    await mkdir(join(datasetDirectory, "data/insider_transactions"), { recursive: true });
    await writeFile(join(datasetDirectory, "data/insider_transactions/2024.parquet"), "stub");

    const built = await materializeSecOwnershipSqlite({
      datasetDirectory,
      databasePath: join(datasetDirectory, "out.db"),
      snapshot: snapshotFor(Buffer.from("stub")) as never,
      readParquetFile: async () => TRANSACTIONS,
    });

    expect(built.tables).toEqual([{ table: "insider_transactions", rows: 2 }]);

    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(built.database);
    try {
      // The point-in-time filter: only the February purchase was knowable by then.
      const rows = db
        .prepare(
          "SELECT transactionCode, shares FROM insider_transactions WHERE availableAt <= ? ORDER BY availableAt"
        )
        .all("2024-02-29T00:00:00.000Z");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ transactionCode: "P" });

      const provenance = db.prepare("SELECT dataset, generated_at FROM dataset_snapshot").all();
      expect(provenance[0]).toMatchObject({ dataset: "austin-starks/sec-ownership-disclosures" });
    } finally {
      db.close();
    }
  });
});

describe("SQLite column types", () => {
  type ParquetRow = Record<string, unknown>;

  // Shaped like hyparquet's output: DATE and TIMESTAMP are JS Dates, INT64 is bigint.
  // 2025 was published before `isCeo` existed and has no `remarks`.
  const FILINGS_2025: ParquetRow[] = [
    {
      accession: "0000320193-25-000001",
      filingDate: new Date("2025-03-14T00:00:00.000Z"),
      availableAt: new Date("2025-03-15T03:59:59.999Z"),
      issuerCik: "0000320193",
      ownerCik: "0001214156",
      ownerName: "Earlier Chief Executive",
      isOfficer: true,
      officerTitle: "Chief Executive Officer",
      // Not a lake column, and null throughout the first file.
      footnoteCount: null,
    },
    {
      accession: "0000320193-25-000002",
      filingDate: new Date("2025-03-17T00:00:00.000Z"),
      availableAt: new Date("2025-03-18T03:59:59.999Z"),
      issuerCik: "0000320193",
      ownerCik: "0001214157",
      ownerName: "Finance Chief",
      isOfficer: true,
      officerTitle: "CFO",
      footnoteCount: null,
    },
  ];
  const FILINGS_2026: ParquetRow[] = [
    {
      accession: "0000320193-26-000003",
      filingDate: new Date("2026-09-11T00:00:00.000Z"),
      availableAt: new Date("2026-09-11T16:08:08.000Z"),
      issuerCik: "0000320193",
      ownerCik: "0001214156",
      ownerName: "Chief Executive",
      isOfficer: true,
      officerTitle: "President & CEO",
      isCeo: true,
      ceoTitleRule: "ceo-title2",
      footnoteCount: 3n,
      remarks: "Shares held in trust",
    },
    {
      accession: "0000320193-26-000003",
      filingDate: new Date("2026-09-11T00:00:00.000Z"),
      availableAt: new Date("2026-09-11T16:08:08.000Z"),
      issuerCik: "0000320193",
      ownerCik: "0009999999",
      ownerName: "Fund LP",
      isOfficer: false,
      officerTitle: null,
      isCeo: false,
      ceoTitleRule: "ceo-title2",
      footnoteCount: 1n,
      remarks: null,
    },
  ];
  const LEGS: ParquetRow[] = [
    { accession: "0000320193-26-000003", rowKind: "nonderiv", rowSk: "1", issuerCik: "0000320193", shares: 1000, pricePerShare: 12.5 },
    { accession: "0000320193-26-000003", rowKind: "nonderiv", rowSk: "2", issuerCik: "0000320193", shares: 500, pricePerShare: 13 },
  ];
  const PARQUET: Record<string, ParquetRow[]> = {
    "insider_filings/2025.parquet": FILINGS_2025,
    "insider_filings/2026.parquet": FILINGS_2026,
    "insider_transactions/2026.parquet": LEGS,
  };
  const manifest = (table: string, years: number[]) => ({
    rows: 2 * years.length,
    years,
    manifests: years.map((year) => ({
      year,
      files: [{ publicPath: `data/${table}/${year}.parquet`, size: 1, sha256: "d".repeat(64) }],
    })),
  });
  const typedSnapshot = {
    schemaVersion: 1,
    dataset: "austin-starks/sec-ownership-disclosures",
    generatedAt: "2026-11-22T00:00:00.000Z",
    totals: { insider_filings: 4, insider_transactions: 2 },
    tables: {
      insider_filings: manifest("insider_filings", [2025, 2026]),
      insider_transactions: manifest("insider_transactions", [2026]),
    },
  } as never;

  async function query(sql: string): Promise<unknown[]> {
    const datasetDirectory = await mkdtemp(join(tmpdir(), "sec-sqlite-typed-"));
    const built = await materializeSecOwnershipSqlite({
      datasetDirectory,
      databasePath: join(datasetDirectory, "out.db"),
      snapshot: typedSnapshot,
      readParquetFile: async (path) => {
        const key = Object.keys(PARQUET).find((suffix) => path.endsWith(suffix));
        if (!key) throw new Error(`unexpected read ${path}`);
        return PARQUET[key] ?? [];
      },
    });
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(built.database);
    try {
      return db.prepare(sql).all();
    } finally {
      db.close();
    }
  }

  it("stores booleans as integers, doubles as reals, and identifiers, dates and timestamps as text", async () => {
    const filings = await query(
      "SELECT typeof(isOfficer) AS officer, typeof(isCeo) AS ceo, typeof(issuerCik) AS cikType, issuerCik, ownerCik, " +
        "filingDate, availableAt FROM insider_filings WHERE ownerName = 'Chief Executive'"
    );
    expect(filings[0]).toMatchObject({
      officer: "integer",
      ceo: "integer",
      cikType: "text",
      issuerCik: "0000320193",
      ownerCik: "0001214156",
      filingDate: "2026-09-11",
      availableAt: "2026-09-11T16:08:08.000Z",
    });
    const legs = await query(
      "SELECT typeof(shares) AS shares, typeof(pricePerShare) AS price FROM insider_transactions WHERE rowSk = '1'"
    );
    expect(legs[0]).toMatchObject({ shares: "real", price: "real" });
  });

  it("answers boolean, date and numeric filters", async () => {
    expect(await query("SELECT ownerName FROM insider_filings WHERE isOfficer = 1")).toHaveLength(3);
    const filedOn = await query("SELECT ownerName FROM insider_filings WHERE filingDate = '2025-03-14'");
    expect(filedOn).toHaveLength(1);
    expect(filedOn[0]).toMatchObject({ ownerName: "Earlier Chief Executive" });
    // As text, "1000.0" > "600" and "12.5" > "9" are both false.
    const large = await query("SELECT rowSk FROM insider_transactions WHERE shares > 600");
    expect(large).toHaveLength(1);
    expect(large[0]).toMatchObject({ rowSk: "1" });
    expect(await query("SELECT rowSk FROM insider_transactions WHERE pricePerShare > 9")).toHaveLength(2);
  });

  it("recomputes CEO columns for a year published before they existed", async () => {
    const ceos = await query("SELECT ownerName, ceoTitleRule FROM insider_filings WHERE isCeo = 1 ORDER BY availableAt");
    expect(ceos).toHaveLength(2);
    expect(ceos[0]).toMatchObject({ ownerName: "Earlier Chief Executive", ceoTitleRule: "ceo-title2" });
    expect(ceos[1]).toMatchObject({ ownerName: "Chief Executive", ceoTitleRule: "ceo-title2" });
    const cfo = await query("SELECT isCeo, ceoTitleRule FROM insider_filings WHERE ownerName = 'Finance Chief'");
    expect(cfo[0]).toMatchObject({ isCeo: 0, ceoTitleRule: "ceo-title2" });
  });

  it("keeps undeclared columns numeric after an all-null first file, and adds a column first seen later", async () => {
    const counted = await query(
      "SELECT ownerName, typeof(footnoteCount) AS kind FROM insider_filings WHERE footnoteCount > 2"
    );
    expect(counted).toHaveLength(1);
    expect(counted[0]).toMatchObject({ ownerName: "Chief Executive", kind: "integer" });
    const remarked = await query("SELECT ownerName, remarks FROM insider_filings WHERE remarks IS NOT NULL");
    expect(remarked).toHaveLength(1);
    expect(remarked[0]).toMatchObject({ ownerName: "Chief Executive", remarks: "Shares held in trust" });
  });
});

describe("a filtered download and the database built from it", () => {
  /**
   * Two tables and two years, so a selection can be wrong in a way that shows.
   * Only `insider_transactions/2024` exists on disk — the shape a real
   * `--table insider_transactions --year 2024` download leaves behind.
   */
  const partialSnapshot = {
    schemaVersion: 1,
    dataset: "austin-starks/sec-ownership-disclosures",
    generatedAt: "2026-09-23T00:00:00.000Z",
    totals: { insider_transactions: 2, insider_filings: 1 },
    tables: {
      insider_filings: {
        rows: 1,
        years: [2006],
        manifests: [
          {
            year: 2006,
            files: [
              {
                publicPath: "data/insider_filings/2006.parquet",
                size: 1,
                sha256: "a".repeat(64),
              },
            ],
          },
        ],
      },
      insider_transactions: {
        rows: 2,
        years: [2023, 2024],
        manifests: [
          {
            year: 2023,
            files: [
              {
                publicPath: "data/insider_transactions/2023.parquet",
                size: 1,
                sha256: "b".repeat(64),
              },
            ],
          },
          {
            year: 2024,
            files: [
              {
                publicPath: "data/insider_transactions/2024.parquet",
                size: 1,
                sha256: "c".repeat(64),
              },
            ],
          },
        ],
      },
    },
  } as never;

  it("selects exactly the files a table-and-year narrowing covers", () => {
    const selected = selectDatasetFiles(partialSnapshot, {
      table: "insider_transactions",
      year: 2024,
    });
    expect(selected.map((entry) => entry.file.publicPath)).toEqual([
      "data/insider_transactions/2024.parquet",
    ]);
  });

  it("selects everything when nothing is narrowed", () => {
    expect(selectDatasetFiles(partialSnapshot)).toHaveLength(3);
  });

  it("builds the database from the files fetched, not the whole snapshot", async () => {
    // The regression: `download --table insider_transactions --year 2024
    // --sqlite` fetched one file, then the build walked every table in the
    // snapshot and died on `insider_filings/2006.parquet`, which it had never
    // asked for. Caught against the live dataset the first time a stranger's
    // command was run end to end.
    const datasetDirectory = await mkdtemp(join(tmpdir(), "sec-sqlite-partial-"));
    await mkdir(join(datasetDirectory, "data/insider_transactions"), { recursive: true });
    await writeFile(
      join(datasetDirectory, "data/insider_transactions/2024.parquet"),
      "stub",
    );

    const read: string[] = [];
    const built = await materializeSecOwnershipSqlite({
      datasetDirectory,
      databasePath: join(datasetDirectory, "out.db"),
      snapshot: partialSnapshot,
      selection: { table: "insider_transactions", year: 2024 },
      readParquetFile: async (path) => {
        read.push(path);
        return TRANSACTIONS;
      },
    });

    expect(read).toHaveLength(1);
    expect(read[0]).toContain("insider_transactions/2024.parquet");
    expect(built.tables).toEqual([{ table: "insider_transactions", rows: 2 }]);
  });

  it("still fails loudly when a selected file is absent", async () => {
    // A truncated download must not quietly produce a database that looks
    // complete; skipping what is missing would hide exactly that.
    const datasetDirectory = await mkdtemp(join(tmpdir(), "sec-sqlite-missing-"));

    await expect(
      materializeSecOwnershipSqlite({
        datasetDirectory,
        databasePath: join(datasetDirectory, "out.db"),
        snapshot: partialSnapshot,
        selection: { table: "insider_transactions", year: 2024 },
      }),
    ).rejects.toThrow();

    // Failed builds must clean up their unique temp file rather than leaving .building-* clutter.
    const entries = await readdir(datasetDirectory);
    expect(entries.filter((entry) => entry.includes(".building"))).toEqual([]);
  });

  it("rejects Parquet paths that escape datasetDirectory, including sibling-prefix paths", async () => {
    const datasetDirectory = await mkdtemp(join(tmpdir(), "sec-sqlite-root-"));
    const siblingName = `${basename(datasetDirectory)}-evil`;
    const escapingSnapshot = {
      ...snapshotFor(Buffer.from("x")),
      tables: {
        insider_transactions: {
          rows: 1,
          years: [2024],
          manifests: [
            {
              year: 2024,
              files: [
                {
                  publicPath: `../${siblingName}/2024.parquet`,
                  size: 1,
                  sha256: "a".repeat(64),
                },
              ],
            },
          ],
        },
      },
    } as never;

    let readCalled = false;
    await expect(
      materializeSecOwnershipSqlite({
        datasetDirectory,
        databasePath: join(datasetDirectory, "out.db"),
        snapshot: escapingSnapshot,
        readParquetFile: async () => {
          readCalled = true;
          return [];
        },
      }),
    ).rejects.toThrow(/resolves outside/);

    expect(readCalled).toBe(false);
    expect((await readdir(datasetDirectory)).filter((entry) => entry.includes(".building"))).toEqual([]);
  });

  it("creates empty tables with declared columns when all selected Parquet files have zero rows", async () => {
    const datasetDirectory = await mkdtemp(join(tmpdir(), "sec-sqlite-empty-"));
    const built = await materializeSecOwnershipSqlite({
      datasetDirectory,
      databasePath: join(datasetDirectory, "out.db"),
      snapshot: snapshotFor(Buffer.from("empty"), 0) as never,
      readParquetFile: async () => [],
    });

    expect(built.tables).toEqual([{ table: "insider_transactions", rows: 0 }]);

    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(built.database);
    try {
      const rows = db.prepare("SELECT accession, shares FROM insider_transactions").all();
      expect(rows).toEqual([]);
      const mode = db.prepare("PRAGMA journal_mode").get() as { journal_mode?: string };
      expect(mode.journal_mode?.toLowerCase()).toBe("delete");
    } finally {
      db.close();
    }

    // Checkpointed and switched to DELETE mode: no -wal, -shm, or .building-* files left behind.
    const entries = await readdir(datasetDirectory);
    expect(entries).toEqual(["out.db"]);
  });

  it("preserves full Parquet schema parity on empty materialized tables", async () => {
    const datasetDirectory = await mkdtemp(join(tmpdir(), "sec-sqlite-empty-schema-"));
    const emptyFile = (table: string) => ({
      rows: 0,
      years: [2026],
      manifests: [
        {
          year: 2026,
          files: [{ publicPath: `data/${table}/2026.parquet`, size: 0, sha256: "e".repeat(64) }],
        },
      ],
    });
    const fullEmptySnapshot = {
      schemaVersion: 1,
      dataset: "austin-starks/sec-ownership-disclosures",
      generatedAt: "2026-12-01T00:00:00.000Z",
      totals: {
        insider_filings: 0,
        insider_transactions: 0,
        institutional_filings: 0,
        institutional_holdings: 0,
      },
      tables: {
        insider_filings: emptyFile("insider_filings"),
        insider_transactions: emptyFile("insider_transactions"),
        institutional_filings: emptyFile("institutional_filings"),
        institutional_holdings: emptyFile("institutional_holdings"),
      },
    } as never;

    const built = await materializeSecOwnershipSqlite({
      datasetDirectory,
      databasePath: join(datasetDirectory, "out.db"),
      snapshot: fullEmptySnapshot,
      readParquetFile: async () => [],
    });

    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(built.database);
    try {
      expect(
        db.prepare("SELECT accession, resolvedTicker, totalValue, rawArchiveKey FROM insider_transactions").all(),
      ).toEqual([]);
      expect(
        db
          .prepare("SELECT accession, resolvedTicker, valueUnitSource, rawArchiveKey FROM institutional_holdings")
          .all(),
      ).toEqual([]);
      expect(
        db.prepare("SELECT accession, resolvedTicker, isCeo, ceoTitleRule, aff10b5One FROM insider_filings").all(),
      ).toEqual([]);
      expect(
        db
          .prepare("SELECT accession, availabilitySource, amendmentNo, rawArchiveKey FROM institutional_filings")
          .all(),
      ).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("refreshes an existing WAL database in place without unlinking it or breaking concurrent WAL readers", async () => {
    const datasetDirectory = await mkdtemp(join(tmpdir(), "sec-sqlite-live-wal-"));
    const databasePath = join(datasetDirectory, "out.db");
    const snapshot = snapshotFor(Buffer.from("stub")) as never;

    await materializeSecOwnershipSqlite({
      datasetDirectory,
      databasePath,
      snapshot,
      readParquetFile: async () => TRANSACTIONS,
    });
    const inodeBefore = (await stat(databasePath)).ino;

    const { DatabaseSync } = await import("node:sqlite");
    const writer = new DatabaseSync(databasePath);
    const reader = new DatabaseSync(databasePath);
    try {
      writer.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE user_notes(value INTEGER);
        INSERT INTO user_notes VALUES (42);
      `);
      // Open a WAL read transaction before the refresh runs.
      reader.exec("BEGIN");
      const beforeRefresh = reader
        .prepare("SELECT accession, shares FROM insider_transactions ORDER BY accession")
        .all();
      expect(beforeRefresh).toHaveLength(2);
      expect(beforeRefresh[0]).toMatchObject({ accession: "0001", shares: 1000 });

      const updatedTransactions = [
        {
          accession: "0009",
          rowKind: "nonderiv",
          rowSk: "1",
          issuerCik: "320193",
          issuerTicker: "AAPL",
          availableAt: "2024-05-01T21:00:00.000Z",
          transactionCode: "P",
          shares: 2500,
        },
      ];

      await materializeSecOwnershipSqlite({
        datasetDirectory,
        databasePath,
        snapshot: snapshotFor(Buffer.from("stub"), updatedTransactions.length) as never,
        readParquetFile: async () => updatedTransactions,
      });

      // Live DB file must never be unlinked/replaced with a new inode.
      const inodeAfter = (await stat(databasePath)).ino;
      expect(inodeAfter).toBe(inodeBefore);

      // The open WAL reader still sees its consistent pre-refresh snapshot without ENOENT.
      const duringTx = reader
        .prepare("SELECT accession, shares FROM insider_transactions ORDER BY accession")
        .all();
      expect(duringTx).toHaveLength(2);
      expect(duringTx[0]).toMatchObject({ accession: "0001", shares: 1000 });
      reader.exec("COMMIT");

      // After committing its read snapshot, the same open reader sees the refreshed data.
      const afterTx = reader
        .prepare("SELECT accession, shares FROM insider_transactions ORDER BY accession")
        .all();
      expect(afterTx).toHaveLength(1);
      expect(afterTx[0]).toMatchObject({ accession: "0009", shares: 2500 });

      // Existing open writer retains its table and can keep writing on the same inode.
      writer.exec("INSERT INTO user_notes VALUES (43)");
      const fresh = new DatabaseSync(databasePath, { readOnly: true });
      try {
        expect(fresh.prepare("SELECT value FROM user_notes ORDER BY value").all()).toEqual([
          { value: 42 },
          { value: 43 },
        ]);
        expect(fresh.prepare("PRAGMA integrity_check").get()).toMatchObject({ integrity_check: "ok" });
      } finally {
        fresh.close();
      }
    } finally {
      reader.close();
      writer.close();
    }
  });

  it("preserves an existing database and uncommitted writer when publication hits a busy lock", async () => {
    const datasetDirectory = await mkdtemp(join(tmpdir(), "sec-sqlite-busy-"));
    const databasePath = join(datasetDirectory, "out.db");
    const snapshot = snapshotFor(Buffer.from("stub")) as never;

    await materializeSecOwnershipSqlite({
      datasetDirectory,
      databasePath,
      snapshot,
      readParquetFile: async () => TRANSACTIONS,
    });

    const { DatabaseSync } = await import("node:sqlite");
    const writer = new DatabaseSync(databasePath);
    try {
      writer.exec(
        "PRAGMA journal_mode = WAL; BEGIN IMMEDIATE; UPDATE insider_transactions SET issuerTicker = 'LOCKED' WHERE accession = '0001';",
      );
      await expect(
        materializeSecOwnershipSqlite({
          datasetDirectory,
          databasePath,
          snapshot,
          busyTimeoutMs: 50,
          readParquetFile: async () => TRANSACTIONS,
        }),
      ).rejects.toThrow(/locked|busy/i);
      writer.exec("COMMIT");

      const fresh = new DatabaseSync(databasePath, { readOnly: true });
      try {
        expect(
          fresh.prepare("SELECT issuerTicker FROM insider_transactions WHERE accession = '0001'").get(),
        ).toMatchObject({ issuerTicker: "LOCKED" });
      } finally {
        fresh.close();
      }
    } finally {
      writer.close();
    }
  });

  it("preserves orphaned recovery files and corrupt destination files without clobbering them", async () => {
    const datasetDirectory = await mkdtemp(join(tmpdir(), "sec-sqlite-recovery-"));
    const databasePath = join(datasetDirectory, "out.db");
    const snapshot = snapshotFor(Buffer.from("stub")) as never;

    await writeFile(`${databasePath}-wal`, "journal requiring recovery");
    await expect(
      materializeSecOwnershipSqlite({
        datasetDirectory,
        databasePath,
        snapshot,
        readParquetFile: async () => TRANSACTIONS,
      }),
    ).rejects.toThrow(/recovery files/);
    expect(await readFile(`${databasePath}-wal`, "utf8")).toBe("journal requiring recovery");

    await writeFile(databasePath, "not a sqlite database");
    await expect(
      materializeSecOwnershipSqlite({
        datasetDirectory,
        databasePath,
        snapshot,
        readParquetFile: async () => TRANSACTIONS,
      }),
    ).rejects.toThrow(/not a database/);
    expect(await readFile(databasePath, "utf8")).toBe("not a sqlite database");
  });

  it("rejects NaN and ±Infinity values cleanly in bindable() without touching an existing DB", async () => {
    const datasetDirectory = await mkdtemp(join(tmpdir(), "sec-sqlite-nonfinite-"));
    const databasePath = join(datasetDirectory, "out.db");
    const snapshot = snapshotFor(Buffer.from("stub")) as never;

    await materializeSecOwnershipSqlite({
      datasetDirectory,
      databasePath,
      snapshot,
      readParquetFile: async () => TRANSACTIONS,
    });

    for (const badValue of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      await expect(
        materializeSecOwnershipSqlite({
          datasetDirectory,
          databasePath,
          snapshot,
          readParquetFile: async () => [{ ...TRANSACTIONS[0]!, shares: badValue }],
        }),
      ).rejects.toThrow(/non-finite/i);
    }

    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      expect(db.prepare("SELECT COUNT(*) AS n FROM insider_transactions").get()).toMatchObject({ n: 2 });
    } finally {
      db.close();
    }
  });

  it("preflights SQLite disk space (including refresh headroom) and rejects insufficient space before staging", async () => {
    const datasetDirectory = await mkdtemp(join(tmpdir(), "sec-sqlite-space-"));
    const databasePath = join(datasetDirectory, "out.db");
    const smallSnapshot = snapshotFor(Buffer.from("stub")) as never;

    expect(estimateSecOwnershipSqliteBytes(smallSnapshot)).toBe(64_000_000);
    const freshPlan = await secOwnershipSqlitePlan(databasePath, smallSnapshot);
    expect(freshPlan.enoughSpace).toBe(true);
    expect(freshPlan.estimatedBytes).toBe(64_000_000);

    // Once a database already exists, refresh headroom doubles the budget (staged + journal/copy).
    await writeFile(databasePath, Buffer.alloc(1024));
    const refreshPlan = await secOwnershipSqlitePlan(databasePath, smallSnapshot);
    expect(refreshPlan.estimatedBytes).toBe(128_000_000);

    // Huge snapshot exceeding available disk space fails preflight before reading Parquet.
    const hugeSnapshot = {
      ...snapshotFor(Buffer.from("x")),
      tables: {
        insider_transactions: {
          rows: 2,
          years: [2024],
          manifests: [
            {
              year: 2024,
              files: [
                {
                  publicPath: "data/insider_transactions/2024.parquet",
                  size: 100_000_000_000_000,
                  sha256: "a".repeat(64),
                },
              ],
            },
          ],
        },
      },
    } as never;

    let readCalled = false;
    let observedPlan: DatasetSqlitePlan | null = null;
    await expect(
      materializeSecOwnershipSqlite({
        datasetDirectory,
        databasePath: join(datasetDirectory, "huge.db"),
        snapshot: hugeSnapshot,
        onPlan: (plan) => {
          observedPlan = plan;
        },
        readParquetFile: async () => {
          readCalled = true;
          return TRANSACTIONS;
        },
      }),
    ).rejects.toThrow(/Insufficient disk space for SQLite/);

    expect(readCalled).toBe(false);
    expect(observedPlan).not.toBeNull();
    expect((observedPlan as DatasetSqlitePlan | null)?.enoughSpace).toBe(false);
  });

  it("verifies on-disk Parquet SHA-256 checksums before importing into SQLite", async () => {
    const datasetDirectory = await mkdtemp(join(tmpdir(), "sec-sqlite-sha-"));
    const databasePath = join(datasetDirectory, "out.db");
    const shardBytes = Buffer.from("valid-parquet-bytes");
    await mkdir(join(datasetDirectory, "data/insider_transactions"), { recursive: true });
    await writeFile(join(datasetDirectory, "data/insider_transactions/2024.parquet"), shardBytes);

    const validSnapshot = snapshotFor(shardBytes) as never;
    const built = await materializeSecOwnershipSqlite({
      datasetDirectory,
      databasePath,
      snapshot: validSnapshot,
      verifyChecksums: true,
      readParquetFile: async () => TRANSACTIONS,
    });
    expect(built.tables).toEqual([{ table: "insider_transactions", rows: 2 }]);

    // Corrupt the on-disk Parquet file: import must fail BEFORE reading Parquet and leave existing DB intact.
    await writeFile(join(datasetDirectory, "data/insider_transactions/2024.parquet"), Buffer.from("corrupted-bytes"));
    let readCalled = false;
    await expect(
      materializeSecOwnershipSqlite({
        datasetDirectory,
        databasePath,
        snapshot: validSnapshot,
        verifyChecksums: true,
        readParquetFile: async () => {
          readCalled = true;
          return TRANSACTIONS;
        },
      }),
    ).rejects.toThrow(/checksum mismatch/);
    expect(readCalled).toBe(false);

    // Default reader path (no custom reader) also enforces checksum verification before hyparquet reads the file.
    await expect(
      materializeSecOwnershipSqlite({
        datasetDirectory,
        databasePath: join(datasetDirectory, "default-reader.db"),
        snapshot: validSnapshot,
      }),
    ).rejects.toThrow(/checksum mismatch/);
  });

  it("plans bounded row-group-aligned Parquet slices and imports chunks incrementally", async () => {
    expect(planParquetRowSlices(0n, [], 100)).toEqual([]);
    expect(
      planParquetRowSlices(250n, [{ num_rows: 100n }, { num_rows: 150n }], 60),
    ).toEqual([
      { rowStart: 0, rowEnd: 60 },
      { rowStart: 60, rowEnd: 100 },
      { rowStart: 100, rowEnd: 160 },
      { rowStart: 160, rowEnd: 220 },
      { rowStart: 220, rowEnd: 250 },
    ]);
    // Falls back to plain bounded slices if row-group totals do not match num_rows.
    expect(planParquetRowSlices(125n, [{ num_rows: 50n }], 50)).toEqual([
      { rowStart: 0, rowEnd: 50 },
      { rowStart: 50, rowEnd: 100 },
      { rowStart: 100, rowEnd: 125 },
    ]);
    expect(() => planParquetRowSlices(10n, [], 0)).toThrow(/rowChunkSize/);
    expect(() => planParquetRowSlices(-1n, [], 10)).toThrow(/num_rows/);

    const datasetDirectory = await mkdtemp(join(tmpdir(), "sec-sqlite-chunked-"));
    const databasePath = join(datasetDirectory, "out.db");
    const fiveRows = Array.from({ length: 5 }, (_, index) => ({
      accession: `000${index + 1}`,
      rowKind: "nonderiv",
      rowSk: "1",
      issuerCik: "320193",
      issuerTicker: "AAPL",
      availableAt: `2024-02-0${index + 1}T21:00:00.000Z`,
      transactionCode: "P",
      shares: (index + 1) * 100,
      ...(index >= 3 ? { extraTag: `tag-${index}` } : {}),
    }));
    const chunkSizesSeen: number[] = [];
    const progressMessages: string[] = [];

    const built = await materializeSecOwnershipSqlite({
      datasetDirectory,
      databasePath,
      snapshot: snapshotFor(Buffer.from("stub"), fiveRows.length) as never,
      rowChunkSize: 2,
      onProgress: (message) => progressMessages.push(message),
      readParquetChunks: async function* (_path, chunkSize) {
        for (let start = 0; start < fiveRows.length; start += chunkSize) {
          const slice = fiveRows.slice(start, start + chunkSize);
          chunkSizesSeen.push(slice.length);
          yield slice;
        }
      },
    });

    expect(chunkSizesSeen).toEqual([2, 2, 1]);
    expect(progressMessages).toEqual([
      "insider_transactions: 2 rows",
      "insider_transactions: 4 rows",
      "insider_transactions: 5 rows",
    ]);
    expect(built.tables).toEqual([{ table: "insider_transactions", rows: 5 }]);

    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(built.database, { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT accession, shares, extraTag FROM insider_transactions ORDER BY accession")
        .all();
      expect(rows).toHaveLength(5);
      expect(rows[0]).toMatchObject({ accession: "0001", shares: 100, extraTag: null });
      expect(rows[1]).toMatchObject({ accession: "0002", shares: 200, extraTag: null });
      expect(rows[2]).toMatchObject({ accession: "0003", shares: 300, extraTag: null });
      // Row 3 is the second row of chunk 2 ([2, 3]) where extraTag first appears mid-chunk.
      expect(rows[3]).toMatchObject({ accession: "0004", shares: 400, extraTag: "tag-3" });
      expect(rows[4]).toMatchObject({ accession: "0005", shares: 500, extraTag: "tag-4" });
    } finally {
      db.close();
    }
  });

  it("rejects imported table row-count mismatches before committing or swapping the SQLite DB", async () => {
    const datasetDirectory = await mkdtemp(join(tmpdir(), "sec-sqlite-rowcount-"));
    const databasePath = join(datasetDirectory, "out.db");
    const initialSnapshot = snapshotFor(Buffer.from("stub"), 2) as never;

    await materializeSecOwnershipSqlite({
      datasetDirectory,
      databasePath,
      snapshot: initialSnapshot,
      readParquetFile: async () => TRANSACTIONS,
    });

    // Under-count (1 row vs 2 declared) must fail and leave existing DB untouched.
    await expect(
      materializeSecOwnershipSqlite({
        datasetDirectory,
        databasePath,
        snapshot: initialSnapshot,
        readParquetFile: async () => [TRANSACTIONS[0]!],
      }),
    ).rejects.toThrow(/insider_transactions row count mismatch: snapshot declares 2, Parquet contains 1/);

    // Over-count (3 rows vs 2 declared) must fail and leave existing DB untouched.
    await expect(
      materializeSecOwnershipSqlite({
        datasetDirectory,
        databasePath,
        snapshot: initialSnapshot,
        readParquetFile: async () => [...TRANSACTIONS, TRANSACTIONS[0]!],
      }),
    ).rejects.toThrow(/insider_transactions row count mismatch: snapshot declares 2, Parquet contains 3/);

    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      expect(db.prepare("SELECT COUNT(*) AS n FROM insider_transactions").get()).toMatchObject({ n: 2 });
    } finally {
      db.close();
    }
    const entries = await readdir(datasetDirectory);
    expect(entries.filter((entry) => entry.includes(".partial-"))).toEqual([]);
  });
});

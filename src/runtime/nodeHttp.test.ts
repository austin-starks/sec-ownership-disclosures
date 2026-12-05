import { nodeFetchHttp, parseRetryAfterMs } from "./nodeHttp";

function mockResponse(
  body: string | Buffer,
  init: {
    status?: number;
    headers?: Record<string, string>;
    onCancel?: () => void;
  } = {},
): Response {
  const status = init.status ?? 200;
  const bytes = typeof body === "string" ? Buffer.from(body) : body;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(bytes));
      controller.close();
    },
    cancel() {
      init.onCancel?.();
    },
  });
  return new Response(stream, init.headers ? { status, headers: init.headers } : { status });
}

describe("nodeFetchHttp", () => {
  it("paces concurrent requests at <= 10 req/s by default and sends the declared User-Agent", async () => {
    const timestamps: number[] = [];
    const seenHeaders: Array<string | null> = [];
    const http = nodeFetchHttp({
      userAgent: "TestApp (test@example.com)",
      fetcher: (async (_input: string | URL | Request, init?: RequestInit) => {
        timestamps.push(Date.now());
        seenHeaders.push(new Headers(init?.headers).get("User-Agent"));
        return mockResponse("ok");
      }) as typeof fetch,
    });

    await Promise.all([
      http.get("https://www.sec.gov/Archives/a"),
      http.get("https://www.sec.gov/Archives/b"),
      http.get("https://www.sec.gov/Archives/c"),
    ]);

    expect(seenHeaders).toEqual([
      "TestApp (test@example.com)",
      "TestApp (test@example.com)",
      "TestApp (test@example.com)",
    ]);
    expect(timestamps).toHaveLength(3);
    // Default pacing is >= 100ms (<= 10 req/s); allow small timer jitter.
    expect(timestamps[1]! - timestamps[0]!).toBeGreaterThanOrEqual(95);
    expect(timestamps[2]! - timestamps[1]!).toBeGreaterThanOrEqual(95);
  });

  it("retries 429 and 503 with backoff, cancels non-2xx bodies, and succeeds", async () => {
    let attempts = 0;
    let cancels = 0;
    const http = nodeFetchHttp({
      userAgent: "TestApp (test@example.com)",
      minRequestIntervalMs: 0,
      retries: 3,
      retryDelayMs: 5,
      fetcher: (async () => {
        attempts += 1;
        if (attempts === 1) {
          return mockResponse("rate limited", {
            status: 429,
            onCancel: () => {
              cancels += 1;
            },
          });
        }
        if (attempts === 2) {
          return mockResponse("unavailable", {
            status: 503,
            onCancel: () => {
              cancels += 1;
            },
          });
        }
        return mockResponse("payload");
      }) as typeof fetch,
    });

    const body = await http.get("https://www.sec.gov/Archives/edgar/data/1/2.txt");
    expect(body.toString("utf8")).toBe("payload");
    expect(attempts).toBe(3);
    expect(cancels).toBe(2);
  });

  it("does not retry 404 or 403, preserves numeric status, and cancels the error body", async () => {
    for (const status of [404, 403]) {
      let attempts = 0;
      let cancelled = false;
      const http = nodeFetchHttp({
        userAgent: "TestApp (test@example.com)",
        minRequestIntervalMs: 0,
        retries: 3,
        retryDelayMs: 1,
        fetcher: (async () => {
          attempts += 1;
          return mockResponse("denied", {
            status,
            onCancel: () => {
              cancelled = true;
            },
          });
        }) as typeof fetch,
      });

      await expect(http.get("https://www.sec.gov/Archives/missing")).rejects.toMatchObject({ status });
      expect(attempts).toBe(1);
      expect(cancelled).toBe(true);
    }
  });

  it("implements getRange with Range header, Content-Range parsing, and 429/503 retry", async () => {
    const seenRanges: Array<string | null> = [];
    let attempts = 0;
    const http = nodeFetchHttp({
      userAgent: "TestApp (test@example.com)",
      minRequestIntervalMs: 0,
      retries: 2,
      retryDelayMs: 1,
      fetcher: (async (_input: string | URL | Request, init?: RequestInit) => {
        attempts += 1;
        seenRanges.push(new Headers(init?.headers).get("Range"));
        if (attempts === 1) {
          return mockResponse("busy", { status: 503 });
        }
        return mockResponse(Buffer.from("hello"), {
          status: 206,
          headers: { "Content-Range": "bytes 0-4/1024" },
        });
      }) as typeof fetch,
    });

    const result = await http.getRange!("https://www.sec.gov/files/archive.zip", "bytes=0-4");
    expect(seenRanges).toEqual(["bytes=0-4", "bytes=0-4"]);
    expect(result.body.toString("utf8")).toBe("hello");
    expect(result.totalBytes).toBe(1024);
  });

  it("cancels body and rejects when getRange receives 200 instead of 206 or lacks Content-Range total", async () => {
    let fullCancelled = false;
    const fullHttp = nodeFetchHttp({
      userAgent: "TestApp (test@example.com)",
      minRequestIntervalMs: 0,
      retries: 2,
      retryDelayMs: 1,
      fetcher: (async () =>
        mockResponse("whole-440mb-file", {
          status: 200,
          onCancel: () => {
            fullCancelled = true;
          },
        })) as typeof fetch,
    });

    await expect(fullHttp.getRange!("https://www.sec.gov/files/archive.zip", "bytes=-128")).rejects.toThrow(
      /206/,
    );
    expect(fullCancelled).toBe(true);

    let missingHeaderCancelled = false;
    const badRangeHttp = nodeFetchHttp({
      userAgent: "TestApp (test@example.com)",
      minRequestIntervalMs: 0,
      retries: 0,
      fetcher: (async () =>
        mockResponse("partial", {
          status: 206,
          headers: { "Content-Range": "bytes 0-6/*" },
          onCancel: () => {
            missingHeaderCancelled = true;
          },
        })) as typeof fetch,
    });

    await expect(badRangeHttp.getRange!("https://www.sec.gov/files/archive.zip", "bytes=0-6")).rejects.toThrow(
      /Content-Range/i,
    );
    expect(missingHeaderCancelled).toBe(true);
  });

  it("validates Range prefix, Content-Range bounds, and body length matching Content-Range", async () => {
    const http = nodeFetchHttp({
      userAgent: "TestApp (test@example.com)",
      minRequestIntervalMs: 0,
      retries: 0,
      fetcher: (async () => {
        throw new Error("should not call fetch on invalid Range header");
      }) as typeof fetch,
    });
    await expect(http.getRange!("https://www.sec.gov/files/archive.zip", "items=0-5")).rejects.toThrow(/bytes=/);

    // Invalid bounds: start > end and end >= total
    for (const invalidHeader of ["bytes 10-5/100", "bytes 0-100/100", "bytes 0-5/0"]) {
      let cancelled = false;
      const badBoundsHttp = nodeFetchHttp({
        userAgent: "TestApp (test@example.com)",
        minRequestIntervalMs: 0,
        retries: 0,
        fetcher: (async () =>
          mockResponse("hello", {
            status: 206,
            headers: { "Content-Range": invalidHeader },
            onCancel: () => {
              cancelled = true;
            },
          })) as typeof fetch,
      });
      await expect(badBoundsHttp.getRange!("https://www.sec.gov/files/archive.zip", "bytes=0-4")).rejects.toThrow(
        /Content-Range/i,
      );
      expect(cancelled).toBe(true);
    }

    // Truncated body shorter than end - start + 1 retries and fails cleanly if it stays truncated
    let truncatedAttempts = 0;
    const truncatedHttp = nodeFetchHttp({
      userAgent: "TestApp (test@example.com)",
      minRequestIntervalMs: 0,
      retries: 1,
      retryDelayMs: 1,
      fetcher: (async () => {
        truncatedAttempts += 1;
        return mockResponse("hi", {
          status: 206,
          headers: { "Content-Range": "bytes 0-4/100" },
        });
      }) as typeof fetch,
    });
    await expect(truncatedHttp.getRange!("https://www.sec.gov/files/archive.zip", "bytes=0-4")).rejects.toThrow(
      /does not match Content-Range length/,
    );
    expect(truncatedAttempts).toBe(2);
  });
});

describe("parseRetryAfterMs", () => {
  it("parses delta-seconds, HTTP-dates, caps at 60s, and rejects negative/float/malformed values", () => {
    const now = Date.UTC(2026, 9, 21, 7, 28, 0);

    // Delta-seconds
    expect(parseRetryAfterMs("0", now)).toBe(0);
    expect(parseRetryAfterMs("5", now)).toBe(5_000);
    expect(parseRetryAfterMs("120", now)).toBe(60_000);

    // HTTP-date
    expect(parseRetryAfterMs("Wed, 21 Oct 2026 07:28:15 GMT", now)).toBe(15_000);
    expect(parseRetryAfterMs("Wed, 21 Oct 2026 07:35:00 GMT", now)).toBe(60_000);
    expect(parseRetryAfterMs("Wed, 21 Oct 2026 07:27:00 GMT", now)).toBe(0);

    // Negative, float, malformed, empty
    expect(parseRetryAfterMs("-5", now)).toBeNull();
    expect(parseRetryAfterMs("1.5", now)).toBeNull();
    expect(parseRetryAfterMs("-1.5", now)).toBeNull();
    expect(parseRetryAfterMs("not-a-date", now)).toBeNull();
    expect(parseRetryAfterMs("   ", now)).toBeNull();
    expect(parseRetryAfterMs(null, now)).toBeNull();
  });
});

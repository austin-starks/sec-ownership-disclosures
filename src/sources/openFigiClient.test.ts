import { chunkCusips, OpenFigiClient } from "./openFigiClient";

function okJsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

describe("OpenFigiClient", () => {
  it("maps valid results, treats warnings/empty data as not_found, and classifies result.error as error", async () => {
    const client = new OpenFigiClient({
      minRequestIntervalMs: 0,
      fetcher: async () =>
        okJsonResponse([
          {
            data: [
              {
                exchCode: "US",
                ticker: "AAPL",
                name: "APPLE INC",
                shareClassFIGI: "BBG001S5N8V8",
                securityType: "Common Stock",
                marketSector: "Equity",
              },
              {
                exchCode: "GR",
                ticker: "APC",
                name: "APPLE INC",
                shareClassFIGI: "BBG001S5N8V8",
                securityType: "Common Stock",
                marketSector: "Equity",
              },
            ],
          },
          { warning: "No identifier found." },
          { error: "Invalid idValue format" },
        ]),
    });

    const results = await client.mapBatch(["037833100", "000000001", "BAD"]);

    expect(results).toEqual([
      {
        cusip: "037833100",
        outcome: "mapped",
        shareClassFigi: "BBG001S5N8V8",
        usTicker: "AAPL",
        tickers: ["AAPL", "APC"],
        securityType: "Common Stock",
        marketSector: "Equity",
        name: "APPLE INC",
        venueRows: 2,
      },
      {
        cusip: "000000001",
        outcome: "not_found",
        shareClassFigi: null,
        usTicker: null,
        tickers: [],
        securityType: null,
        marketSector: null,
        name: null,
        venueRows: 0,
      },
      {
        cusip: "BAD",
        outcome: "error",
        error: "Invalid idValue format",
        shareClassFigi: null,
        usTicker: null,
        tickers: [],
        securityType: null,
        marketSector: null,
        name: null,
        venueRows: 0,
      },
    ]);
  });

  it("preserves original error details and cause on failure", async () => {
    const client = new OpenFigiClient({
      minRequestIntervalMs: 0,
      retryDelayMs: 1,
      fetcher: async () => okJsonResponse({ unexpected: true }, 400),
    });

    await expect(client.mapBatch(["037833100"])).rejects.toThrow(/HTTP 400/);

    const transportErr = new Error("socket hang up");
    const failing = new OpenFigiClient({
      minRequestIntervalMs: 0,
      retryDelayMs: 1,
      fetcher: async () => {
        throw transportErr;
      },
    });

    let caught: unknown;
    try {
      await failing.mapBatch(["037833100"]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("socket hang up");
    expect((caught as Error & { cause?: unknown }).cause).toBe(transportErr);
  });

  it("serializes concurrent mapBatch calls so overlapping requests respect minRequestIntervalMs", async () => {
    const timestamps: number[] = [];
    const intervalMs = 40;
    const client = new OpenFigiClient({
      minRequestIntervalMs: intervalMs,
      fetcher: async () => {
        timestamps.push(Date.now());
        return okJsonResponse([{ warning: "No identifier found." }]);
      },
    });

    await Promise.all([
      client.mapBatch(["111111101"]),
      client.mapBatch(["222222102"]),
      client.mapBatch(["333333103"]),
    ]);

    expect(timestamps).toHaveLength(3);
    // Allow minor timer jitter while still proving strict serialization.
    expect(timestamps[1]! - timestamps[0]!).toBeGreaterThanOrEqual(intervalMs - 10);
    expect(timestamps[2]! - timestamps[1]!).toBeGreaterThanOrEqual(intervalMs - 10);
  });

  it("retries 429 responses, records rateLimitHits, and succeeds", async () => {
    let attempts = 0;
    const client = new OpenFigiClient({
      minRequestIntervalMs: 0,
      rateLimitBackoffMs: 5,
      fetcher: async () => {
        attempts += 1;
        if (attempts === 1) return okJsonResponse({}, 429);
        return okJsonResponse([{ warning: "No identifier found." }]);
      },
    });

    const results = await client.mapBatch(["037833100"]);
    expect(results).toHaveLength(1);
    expect(results[0]!.outcome).toBe("not_found");
    expect(client.observedRateLimitHits).toBe(1);
    expect(attempts).toBe(2);
  });

  it("holds concurrent queued requests across a 429 cooldown without clobbering nextRequestAt", async () => {
    const intervalMs = 25;
    const backoffMs = 120;
    const callTimestamps: number[] = [];
    let rateLimitedAt = 0;
    let calls = 0;

    const client = new OpenFigiClient({
      minRequestIntervalMs: intervalMs,
      rateLimitBackoffMs: backoffMs,
      fetcher: async () => {
        calls += 1;
        const now = Date.now();
        callTimestamps.push(now);
        if (calls === 1) {
          // Return 429 while the second concurrent request is already sleeping in pace().
          await new Promise((resolve) => setTimeout(resolve, 5));
          rateLimitedAt = Date.now();
          return okJsonResponse({}, 429);
        }
        return okJsonResponse([{ warning: "No identifier found." }]);
      },
    });

    const [first, second] = await Promise.all([
      client.mapBatch(["111111101"]),
      client.mapBatch(["222222102"]),
    ]);

    expect(first[0]!.outcome).toBe("not_found");
    expect(second[0]!.outcome).toBe("not_found");
    expect(client.observedRateLimitHits).toBe(1);
    expect(callTimestamps).toHaveLength(3);
    expect(rateLimitedAt).toBeGreaterThan(0);
    // Neither the queued sibling nor the retry may fire during the 429 cooldown.
    expect(callTimestamps[1]! - rateLimitedAt).toBeGreaterThanOrEqual(backoffMs - 15);
    expect(callTimestamps[2]! - callTimestamps[1]!).toBeGreaterThanOrEqual(intervalMs - 10);
  });

  it("attaches an AbortSignal timeout in the default fetcher", async () => {
    const originalFetch = globalThis.fetch;
    const seenSignals: Array<AbortSignal | null | undefined> = [];
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      seenSignals.push(init?.signal);
      return okJsonResponse([{ warning: "No identifier found." }]) as unknown as Response;
    }) as typeof fetch;

    try {
      const client = new OpenFigiClient({ minRequestIntervalMs: 0, requestTimeoutMs: 5_000 });
      const results = await client.mapBatch(["037833100"]);
      expect(results[0]!.outcome).toBe("not_found");
      expect(seenSignals).toHaveLength(1);
      expect(seenSignals[0]).toBeInstanceOf(AbortSignal);
      expect(seenSignals[0]?.aborted).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("retries truncated or corrupted JSON body errors on HTTP 200 and succeeds", async () => {
    let attempts = 0;
    const client = new OpenFigiClient({
      minRequestIntervalMs: 0,
      retryDelayMs: 1,
      fetcher: async () => {
        attempts += 1;
        if (attempts === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => {
              throw new SyntaxError("Unexpected end of JSON input");
            },
          };
        }
        if (attempts === 2) {
          return {
            ok: true,
            status: 200,
            json: async () => {
              throw new TypeError("terminated");
            },
          };
        }
        return okJsonResponse([{ warning: "No identifier found." }]);
      },
    });

    const results = await client.mapBatch(["037833100"]);
    expect(attempts).toBe(3);
    expect(results).toHaveLength(1);
    expect(results[0]?.outcome).toBe("not_found");
  });

  it("rejects non-positive or non-integer chunkSize in chunkCusips instead of looping forever", () => {
    expect(() => chunkCusips(["037833100"], 0)).toThrow(/positive integer/i);
    expect(() => chunkCusips(["037833100"], -5)).toThrow(/positive integer/i);
    expect(() => chunkCusips(["037833100"], 1.5)).toThrow(/positive integer/i);
    expect(() => chunkCusips(["037833100"], Number.NaN)).toThrow(/positive integer/i);
    expect(chunkCusips(["A", "B", "C"], 2)).toEqual([["A", "B"], ["C"]]);
  });
});

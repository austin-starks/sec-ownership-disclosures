import { RetryError, describeError, retryWithExponentialBackoff } from "./retry";

describe("retryWithExponentialBackoff", () => {
  it("never writes retry logs to stdout (console.log) and routes through onRetry or stderr", async () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      let attempts = 0;
      const result = await retryWithExponentialBackoff(
        async () => {
          attempts += 1;
          if (attempts < 2) throw new Error("transient boom");
          return "ok";
        },
        { maxRetries: 3, baseDelayMs: 1, maxJitterMs: 1 },
      );

      expect(result).toBe("ok");
      expect(logSpy).not.toHaveBeenCalled();
      expect(errSpy).toHaveBeenCalledTimes(1);

      errSpy.mockClear();
      const observed: Array<{ attempt: number; delayMs: number; message: string }> = [];
      let hookAttempts = 0;
      await retryWithExponentialBackoff(
        async () => {
          hookAttempts += 1;
          if (hookAttempts < 2) throw new Error("hooked boom");
          return "ok";
        },
        {
          maxRetries: 3,
          baseDelayMs: 1,
          maxJitterMs: 1,
          onRetry: ({ attempt, delayMs, error }) =>
            observed.push({ attempt, delayMs, message: error.message }),
        },
      );

      expect(logSpy).not.toHaveBeenCalled();
      expect(errSpy).not.toHaveBeenCalled();
      expect(observed).toEqual([{ attempt: 1, delayMs: 1, message: "hooked boom" }]);
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it("wraps exhausted attempts in RetryError and preserves the last message in describeError", async () => {
    await expect(
      retryWithExponentialBackoff(
        async () => {
          throw new Error("always fails");
        },
        { maxRetries: 2, baseDelayMs: 1, maxJitterMs: 1, onRetry: () => undefined },
      ),
    ).rejects.toThrow(RetryError);

    const err = new RetryError("Request failed after 2 retries.", [
      new Error("first"),
      new Error("last reason"),
    ]);
    expect(describeError(err)).toBe("Request failed after 2 retries. last: last reason");
  });
});

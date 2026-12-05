import {
  edgarArchiveUrl,
  edgarDailyFormIndexUrl,
  fetchEdgarDailyFormIndex,
  isWeekendEdgarIndexDate,
} from "./edgarDaily";
import type { SecHttp } from "./http";

describe("edgarDailyFormIndexUrl", () => {
  it("builds the verified daily index URL", () => {
    expect(edgarDailyFormIndexUrl("2026-09-11")).toBe(
      "https://www.sec.gov/Archives/edgar/daily-index/2026/QTR3/form.20260911.idx"
    );
  });

  it("rejects a non-date and invalid calendar dates", () => {
    expect(() => edgarDailyFormIndexUrl("20260911")).toThrow("YYYY-MM-DD");
    expect(() => edgarDailyFormIndexUrl("2025-13-45")).toThrow(/valid calendar date/);
    expect(() => edgarDailyFormIndexUrl("2025-00-10")).toThrow(/valid calendar date/);
    expect(() => edgarDailyFormIndexUrl("2025-02-29")).toThrow(/valid calendar date/);
    expect(() => edgarDailyFormIndexUrl("2025-04-31")).toThrow(/valid calendar date/);
    expect(edgarDailyFormIndexUrl("2024-02-29")).toBe(
      "https://www.sec.gov/Archives/edgar/daily-index/2024/QTR1/form.20240229.idx",
    );
  });
});

describe("isWeekendEdgarIndexDate", () => {
  it("skips Saturday and Sunday before HTTP and rejects invalid calendar dates", () => {
    expect(isWeekendEdgarIndexDate("2026-09-19")).toBe(true);
    expect(isWeekendEdgarIndexDate("2026-09-20")).toBe(true);
    expect(isWeekendEdgarIndexDate("2026-09-22")).toBe(false);
    expect(() => isWeekendEdgarIndexDate("2025-13-45")).toThrow(/valid calendar date/);
  });
});

describe("edgarArchiveUrl", () => {
  it("strips leading slashes", () => {
    expect(edgarArchiveUrl("/edgar/data/1/2.txt")).toBe("https://www.sec.gov/Archives/edgar/data/1/2.txt");
    expect(edgarArchiveUrl("edgar/data/1/2.txt")).toBe("https://www.sec.gov/Archives/edgar/data/1/2.txt");
  });

  it("rejects path traversal segments, encoded dot segments, backslashes, and query/hash fragments", () => {
    expect(() => edgarArchiveUrl("../files/secret.txt")).toThrow(/Invalid EDGAR archive path/);
    expect(() => edgarArchiveUrl("edgar/../../secret.txt")).toThrow(/Invalid EDGAR archive path/);
    expect(() => edgarArchiveUrl("edgar/%2e%2e/secret.txt")).toThrow(/Invalid EDGAR archive path/);
    expect(() => edgarArchiveUrl("edgar\\data\\1\\2.txt")).toThrow(/Invalid EDGAR archive path/);
    expect(() => edgarArchiveUrl("edgar/data/1/2.txt?foo=bar")).toThrow(/Invalid EDGAR archive path/);
    expect(() => edgarArchiveUrl("edgar/data/1/2.txt#section")).toThrow(/Invalid EDGAR archive path/);
    expect(() => edgarArchiveUrl("edgar/data/1/2.txt%3Ffoo=bar")).toThrow(/Invalid EDGAR archive path/);
    expect(() => edgarArchiveUrl("edgar/data/1/2.txt%23section")).toThrow(/Invalid EDGAR archive path/);
    expect(() => edgarArchiveUrl("edgar/..\n/secret.txt")).toThrow(/Invalid EDGAR archive path/);
    expect(() => edgarArchiveUrl("edgar/..\r/secret.txt")).toThrow(/Invalid EDGAR archive path/);
    expect(() => edgarArchiveUrl("edgar/..\t/secret.txt")).toThrow(/Invalid EDGAR archive path/);
    expect(() => edgarArchiveUrl("edgar/..%0a/secret.txt")).toThrow(/Invalid EDGAR archive path/);
    expect(() => edgarArchiveUrl("edgar/data/1/2.txt\x7f")).toThrow(/Invalid EDGAR archive path/);
    expect(() => edgarArchiveUrl("")).toThrow(/Invalid EDGAR archive path/);
  });
});

describe("fetchEdgarDailyFormIndex", () => {
  it("returns null on weekends without touching HTTP", async () => {
    const http: SecHttp = {
      get: async () => {
        throw new Error("must not fetch on weekends");
      },
    };
    await expect(fetchEdgarDailyFormIndex(http, "2026-09-19")).resolves.toBeNull();
  });

  it("returns null on 404 and rethrows a weekday 403", async () => {
    const notFound: SecHttp = {
      get: async () => {
        throw Object.assign(new Error("GET -> 404"), { status: 404 });
      },
    };
    await expect(fetchEdgarDailyFormIndex(notFound, "2026-09-22")).resolves.toBeNull();

    const denied: SecHttp = {
      get: async () => {
        throw Object.assign(new Error("GET -> 403"), { status: 403 });
      },
    };
    await expect(fetchEdgarDailyFormIndex(denied, "2026-09-22")).rejects.toThrow("403");
  });
});

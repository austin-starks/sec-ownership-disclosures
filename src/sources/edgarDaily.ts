import type { SecHttp } from "./http";

/**
 * EDGAR daily form index and filing submission text, the daily path for Form
 * 3/4/5 insider filings (the quarterly data sets lag by up to a quarter).
 *
 * Verified 2026-09-14: `daily-index/2026/QTR3/form.20260911.idx` served 895 Form
 * 4, 26 Form 4/A and 128 Form 3 lines, and each listed `edgar/data/{cik}/{accession}.txt`
 * carries an `<ACCEPTANCE-DATETIME>` header and an `<ownershipDocument>` XML body.
 * EDGAR serves 403, not 404, for weekend dates — measured 2026-09-18 from two
 * egresses with the declared UA: every weekday index was 200 and Sat/Sun was
 * 403. Weekend dates are therefore skipped before HTTP. A weekday 403 remains
 * a real denial signal; relabelling it as "unpublished" would hide an egress
 * block and allow the lake to go silently stale.
 */
const EDGAR_ARCHIVES = "https://www.sec.gov/Archives";
const ASCII_CONTROL_CHARS = /[\x00-\x1f\x7f]/;

export function edgarDailyFormIndexUrl(isoDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) throw new Error(`EDGAR daily index date must be YYYY-MM-DD, got "${isoDate}"`);
  const [, year, month, day] = match;
  const yearNum = Number(year);
  const monthNum = Number(month);
  const dayNum = Number(day);
  const check = new Date(Date.UTC(yearNum, monthNum - 1, dayNum));
  if (
    monthNum < 1 ||
    monthNum > 12 ||
    dayNum < 1 ||
    dayNum > 31 ||
    check.getUTCFullYear() !== yearNum ||
    check.getUTCMonth() + 1 !== monthNum ||
    check.getUTCDate() !== dayNum
  ) {
    throw new Error(`EDGAR daily index date is not a valid calendar date: "${isoDate}"`);
  }
  const quarter = Math.floor((monthNum - 1) / 3) + 1;
  return `${EDGAR_ARCHIVES}/edgar/daily-index/${year}/QTR${quarter}/form.${year}${month}${day}.idx`;
}

export function edgarArchiveUrl(fileName: string): string {
  const trimmed = fileName.trim();
  if (
    !trimmed ||
    trimmed.includes("\\") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    ASCII_CONTROL_CHARS.test(trimmed)
  ) {
    throw new Error(`Invalid EDGAR archive path: "${fileName}"`);
  }
  const stripped = trimmed.replace(/^\/+/, "");
  const segments = stripped.split("/");
  if (
    segments.length === 0 ||
    segments.some((segment) => {
      if (!segment || segment === "." || segment === "..") return true;
      try {
        const decoded = decodeURIComponent(segment);
        return (
          decoded === "." ||
          decoded === ".." ||
          decoded.includes("/") ||
          decoded.includes("\\") ||
          decoded.includes("?") ||
          decoded.includes("#") ||
          ASCII_CONTROL_CHARS.test(decoded)
        );
      } catch {
        return true;
      }
    })
  ) {
    throw new Error(`Invalid EDGAR archive path: "${fileName}"`);
  }
  const parsed = new URL(`${EDGAR_ARCHIVES}/${stripped}`);
  if (
    parsed.origin !== "https://www.sec.gov" ||
    !parsed.pathname.startsWith("/Archives/") ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new Error(`Invalid EDGAR archive path: "${fileName}"`);
  }
  return parsed.toString();
}

export function isWeekendEdgarIndexDate(isoDate: string): boolean {
  edgarDailyFormIndexUrl(isoDate);
  const day = new Date(`${isoDate}T12:00:00.000Z`).getUTCDay();
  return day === 0 || day === 6;
}

/** The day's form index text, or null when EDGAR published no index that day. */
export async function fetchEdgarDailyFormIndex(
  http: SecHttp,
  isoDate: string
): Promise<string | null> {
  if (isWeekendEdgarIndexDate(isoDate)) return null;
  try {
    return (await http.get(edgarDailyFormIndexUrl(isoDate))).toString("utf8");
  } catch (error) {
    if (statusOf(error) === 404) return null;
    throw error;
  }
}

/** Full submission text (`.txt`) for an index `File Name`. */
export async function fetchEdgarFilingText(http: SecHttp, fileName: string): Promise<string> {
  return (await http.get(edgarArchiveUrl(fileName))).toString("utf8");
}

function statusOf(error: unknown): number | null {
  if (typeof error !== "object" || error === null) return null;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : null;
}

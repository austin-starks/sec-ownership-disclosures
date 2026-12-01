import type {
  ThirteenFDatasetRows,
  ThirteenFFilingRow,
  ThirteenFHoldingRow,
} from "./infoTable";

/**
 * 13F `value` is reported in two units and the column does not say which: SEC's
 * 2022 amendments switched the information table from thousands of USD to whole
 * USD for filings from 2023-01-01, so summing across the history adds both.
 *
 * The date is a PRIOR, not a verdict — filers disobey it in both directions at
 * scale (4.4% of rows when measured). A filing is internally consistent, so its
 * own median implied price decides, and the date only breaks ties it cannot.
 *
 * Detail and the measurements: designs/2026-09-23-institutional-holdings-ticker-resolution.md
 */

/** Filings from this date report whole dollars; earlier ones report thousands. */
export const THIRTEEN_F_DOLLARS_FROM = "2023-01-01";
const THOUSANDS_TO_DOLLARS = 1000;

export interface ValueNormalizationReport {
  /** Rows scaled from thousands to dollars. */
  scaled: number;
  /** Rows already in dollars, left alone. */
  untouched: number;
  /** No filing row for the accession, so no date to judge by. Left unscaled. */
  unresolvedFilingDate: number;
  /** Filings whose own numbers contradicted their date. Printed on publish. */
  overrodeDate: number;
  /** Too few share rows to judge; the date decided. */
  decidedByDateAlone: number;
}

/** A median holding over $5,000/share cannot be a thousands filing. */
const IMPLAUSIBLE_IF_THOUSANDS = 5;
/**
 * A median holding under $0.15/share (which is $150/share in thousands) is
 * strong evidence of a post-2023 thousands misreport, without misfiring on
 * whole-dollar penny-priced books trading in the $0.15-$0.49 range.
 */
const IMPLAUSIBLE_IF_DOLLARS = 0.15;
/** If >= 25% of share rows exceed $1.00 ($1,000/share if scaled), it is not a thousands filing. */
const IMPLAUSIBLE_IF_THOUSANDS_P75 = 1;
/** At most 5% of share rows may exceed $5.00 ($5,000/share if scaled) in a thousands filing (allows rare BRK.A/NVR). */
const MAX_SHARE_OVER_THOUSANDS_LIMIT = 0.05;
const MIN_ROWS_TO_JUDGE = 5;
/** Independent peer managers (excluding the filing's own CIK) required per CUSIP. */
const MIN_INDEPENDENT_PEERS = 2;
/** Peer-matched CUSIPs required to settle a filing's unit against peer managers. */
const MIN_PEER_MATCHES = 3;
const PLACEHOLDER_CUSIP = "000000000";
/** Warrants and rights are tagged `SH` in 13F tables but trade at option-like sub-dollar prices. */
const NON_COMMON_EQUITY_TITLE = /\b(?:WT|WTS|WARRANT|WARRANTS|RT|RTS|RIGHT|RIGHTS)\b|\*W\s*EXP/i;

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? null;
}

function quantileOfSorted(sorted: readonly number[], q: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))));
  return sorted[index]!;
}

function isOrdinaryShareHolding(holding: ThirteenFHoldingRow): boolean {
  if (holding.sharesType !== "SH") return false;
  if (holding.putCall) return false;
  if (holding.titleOfClass && NON_COMMON_EQUITY_TITLE.test(holding.titleOfClass)) return false;
  return Boolean(holding.value && holding.value > 0 && holding.sharesAmount && holding.sharesAmount > 0);
}

function reportingPeriodKey(filing: ThirteenFFilingRow): string {
  const period = filing.periodOfReport?.trim() || filing.reportCalendarOrQuarter?.trim();
  return period ? `period:${period}` : `undated:${filing.accession}`;
}

function isAlreadyNormalized(holding: ThirteenFHoldingRow): boolean {
  return holding.valueUnitSource !== null && holding.valueUnitSource !== undefined;
}

function filingsByAccession(filings: readonly ThirteenFFilingRow[]): Map<string, ThirteenFFilingRow> {
  const byAccession = new Map<string, ThirteenFFilingRow>();
  for (const filing of filings) {
    if (!byAccession.has(filing.accession)) byAccession.set(filing.accession, filing);
  }
  return byAccession;
}

interface SortedPeerPool {
  prices: readonly number[];
  indexByCik: ReadonlyMap<string, number>;
}

function buildSortedPeerPool(byCik: ReadonlyMap<string, number>): SortedPeerPool {
  const ordered = [...byCik.entries()].sort((left, right) => left[1] - right[1]);
  const prices: number[] = [];
  const indexByCik = new Map<string, number>();
  ordered.forEach(([cik, price], index) => {
    prices.push(price);
    indexByCik.set(cik, index);
  });
  return { prices, indexByCik };
}

/**
 * Exact peer median for a CUSIP excluding `excludeCik` in O(1) over a pre-sorted pool.
 * For an even peer count, uses the geometric mean of the two middle values so two
 * peers disagreeing by 1000x land in the ambiguous band rather than picking a side.
 */
function peerMedianExcludingCik(pool: SortedPeerPool, excludeCik: string): number | null {
  const excludedIndex = pool.indexByCik.get(excludeCik);
  const count = excludedIndex === undefined ? pool.prices.length : pool.prices.length - 1;
  if (count < MIN_INDEPENDENT_PEERS) return null;
  const at = (virtualIndex: number): number =>
    excludedIndex !== undefined && virtualIndex >= excludedIndex
      ? pool.prices[virtualIndex + 1]!
      : pool.prices[virtualIndex]!;
  if (count % 2 === 1) return at(Math.floor(count / 2));
  const low = at(count / 2 - 1);
  const high = at(count / 2);
  return Math.sqrt(low * high);
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Lexical comparison, so a non-ISO date throws rather than being guessed at:
 * `"12/31/2022"` sorts after `"2023-01-01"` and would silently go unscaled.
 */
export function reportsValueInThousands(filingDate: string | null | undefined): boolean {
  if (!filingDate) return false;
  const day = filingDate.slice(0, 10);
  if (!ISO_DATE.test(day)) {
    throw new Error(`filingDate is not ISO (YYYY-MM-DD), refusing to guess its unit: ${filingDate}`);
  }
  return day < THIRTEEN_F_DOLLARS_FROM;
}

export function normalizeThirteenFValuesToDollars(
  rows: ThirteenFDatasetRows,
): ValueNormalizationReport {
  const filingMap = filingsByAccession(rows.filings);
  const report: ValueNormalizationReport = {
    scaled: 0,
    untouched: 0,
    unresolvedFilingDate: 0,
    overrodeDate: 0,
    decidedByDateAlone: 0,
  };

  // Validate every filingDate upfront (lexical date rule throws on non-ISO dates).
  const byDateByAccession = new Map<string, boolean>();
  for (const [accession, filing] of filingMap) {
    byDateByAccession.set(accession, reportsValueInThousands(filing.filingDate));
  }

  // Only ordinary common-share rows: principal amounts, options, and warrants
  // are not common-share counts/prices and would poison the median.
  const unnormalizedAccessions = new Set<string>();
  const alreadyNormalizedDollarAccessions = new Set<string>();
  for (const holding of rows.holdings as ThirteenFHoldingRow[]) {
    if (holding.value === null || holding.value === undefined) continue;
    if (isAlreadyNormalized(holding)) {
      if (holding.valueUnitSource !== "unknown") {
        alreadyNormalizedDollarAccessions.add(holding.accession);
      }
    } else {
      unnormalizedAccessions.add(holding.accession);
    }
  }
  for (const accession of unnormalizedAccessions) {
    alreadyNormalizedDollarAccessions.delete(accession);
  }

  const impliedPrices = new Map<string, number[]>();
  const accessionCusipPrices = new Map<string, Map<string, number[]>>();
  for (const holding of rows.holdings as ThirteenFHoldingRow[]) {
    if (!isOrdinaryShareHolding(holding)) continue;
    const useForAccession = unnormalizedAccessions.has(holding.accession)
      ? !isAlreadyNormalized(holding)
      : alreadyNormalizedDollarAccessions.has(holding.accession) &&
        isAlreadyNormalized(holding) &&
        holding.valueUnitSource !== "unknown";
    if (!useForAccession) continue;

    const impliedPrice = holding.value! / holding.sharesAmount!;
    if (unnormalizedAccessions.has(holding.accession)) {
      const prices = impliedPrices.get(holding.accession) ?? [];
      prices.push(impliedPrice);
      impliedPrices.set(holding.accession, prices);
    }

    if (holding.cusip && holding.cusip !== PLACEHOLDER_CUSIP && filingMap.has(holding.accession)) {
      let byCusip = accessionCusipPrices.get(holding.accession);
      if (!byCusip) {
        byCusip = new Map<string, number[]>();
        accessionCusipPrices.set(holding.accession, byCusip);
      }
      const list = byCusip.get(holding.cusip) ?? [];
      list.push(impliedPrice);
      byCusip.set(holding.cusip, list);
    }
  }

  const filingCusipMedians = new Map<string, Map<string, number>>();
  for (const [accession, byCusip] of accessionCusipPrices) {
    const medians = new Map<string, number>();
    for (const [cusip, list] of byCusip) {
      const rawMedian = median(list);
      if (rawMedian !== null) medians.set(cusip, rawMedian);
    }
    filingCusipMedians.set(accession, medians);
  }

  // Sweep filings within each reporting period in ascending `availableAt` order.
  // Each independent manager (`cik`) holds at most ONE vote per (period, cusip),
  // updated to its latest observation knowable at `availableAt <= filing.availableAt`.
  // Future filings and amendments never retroactively alter earlier filings, and a
  // manager's own amendments never give it a second vote or vote on itself.
  // Undated filings (missing both periodOfReport and reportCalendarOrQuarter)
  // are keyed individually so filings from different years are never pooled.
  const filingsByPeriod = new Map<string, ThirteenFFilingRow[]>();
  for (const filing of filingMap.values()) {
    const period = reportingPeriodKey(filing);
    const list = filingsByPeriod.get(period) ?? [];
    list.push(filing);
    filingsByPeriod.set(period, list);
  }

  const scaleByAccession = new Map<string, boolean>();
  const sourceByAccession = new Map<string, string>();
  for (const accession of alreadyNormalizedDollarAccessions) {
    scaleByAccession.set(accession, false);
  }

  for (const periodFilings of filingsByPeriod.values()) {
    periodFilings.sort(
      (left, right) =>
        left.availableAt.getTime() - right.availableAt.getTime() ||
        left.accession.localeCompare(right.accession),
    );
    const latestByCusipAndCik = new Map<string, Map<string, number>>();
    const recordPeerObservation = (filing: ThirteenFFilingRow, shouldScale: boolean): void => {
      const medians = filingCusipMedians.get(filing.accession);
      if (!medians) return;
      for (const [cusip, rawMedian] of medians) {
        const dollarPrice = shouldScale ? rawMedian * THOUSANDS_TO_DOLLARS : rawMedian;
        let byCik = latestByCusipAndCik.get(cusip);
        if (!byCik) {
          byCik = new Map<string, number>();
          latestByCusipAndCik.set(cusip, byCik);
        }
        byCik.set(filing.cik, dollarPrice);
      }
    };

    let batchStart = 0;
    while (batchStart < periodFilings.length) {
      const batchTime = periodFilings[batchStart]!.availableAt.getTime();
      let batchEnd = batchStart + 1;
      while (
        batchEnd < periodFilings.length &&
        periodFilings[batchEnd]!.availableAt.getTime() === batchTime
      ) {
        batchEnd += 1;
      }

      // Incorporate all filings knowable at `batchTime` (latest per CIK per CUSIP).
      // Already-decided/already-normalized filings use their settled unit; new
      // filings in this timestamp slice start from their date prior.
      for (let i = batchStart; i < batchEnd; i += 1) {
        const filing = periodFilings[i]!;
        if (
          !unnormalizedAccessions.has(filing.accession) &&
          !alreadyNormalizedDollarAccessions.has(filing.accession)
        ) {
          continue;
        }
        const initialScale =
          scaleByAccession.get(filing.accession) ?? byDateByAccession.get(filing.accession)!;
        recordPeerObservation(filing, initialScale);
      }

      // Cache sorted peer pools lazily for CUSIPs queried in this `batchTime` slice.
      const sortedPoolCache = new Map<string, SortedPeerPool | null>();
      const getPeerPool = (cusip: string): SortedPeerPool | null => {
        if (sortedPoolCache.has(cusip)) return sortedPoolCache.get(cusip) ?? null;
        const byCik = latestByCusipAndCik.get(cusip);
        const pool = byCik && byCik.size >= MIN_INDEPENDENT_PEERS ? buildSortedPeerPool(byCik) : null;
        sortedPoolCache.set(cusip, pool);
        return pool;
      };

      for (let i = batchStart; i < batchEnd; i += 1) {
        const filing = periodFilings[i]!;
        const { accession, cik } = filing;
        if (!unnormalizedAccessions.has(accession)) continue;
        const byDate = byDateByAccession.get(accession)!;
        const cusipMedians = filingCusipMedians.get(accession);
        if (cusipMedians) {
          const ratios: number[] = [];
          for (const [cusip, rawPrice] of cusipMedians) {
            const pool = getPeerPool(cusip);
            if (!pool) continue;
            const peerDollar = peerMedianExcludingCik(pool, cik);
            if (peerDollar !== null && peerDollar > 0) ratios.push(rawPrice / peerDollar);
          }
          if (ratios.length >= MIN_PEER_MATCHES) {
            const medianRatio = median(ratios)!;
            if (medianRatio >= 0.2 && medianRatio <= 5) {
              if (byDate) report.overrodeDate += 1;
              scaleByAccession.set(accession, false);
              sourceByAccession.set(accession, "median");
              continue;
            }
            if (medianRatio >= 0.0002 && medianRatio <= 0.005) {
              if (!byDate) report.overrodeDate += 1;
              scaleByAccession.set(accession, true);
              sourceByAccession.set(accession, "median");
              continue;
            }
          }
        }

        const prices = impliedPrices.get(accession) ?? [];
        if (prices.length < MIN_ROWS_TO_JUDGE) {
          report.decidedByDateAlone += 1;
          scaleByAccession.set(accession, byDate);
          sourceByAccession.set(accession, "date");
          continue;
        }

        const sorted = [...prices].sort((a, b) => a - b);
        const implied = sorted[Math.floor(sorted.length / 2)]!;
        const p25 = quantileOfSorted(sorted, 0.25);
        const p75 = quantileOfSorted(sorted, 0.75);
        const overThousandsLimitShare =
          sorted.filter((price) => price > IMPLAUSIBLE_IF_THOUSANDS).length / sorted.length;

        // The data overrides the date prior only when the prior is absurd AND the
        // alternative unit produces a coherent price distribution across the book.
        const contradicted = byDate
          ? implied > IMPLAUSIBLE_IF_THOUSANDS && p25 >= IMPLAUSIBLE_IF_DOLLARS
          : implied < IMPLAUSIBLE_IF_DOLLARS &&
            p75 <= IMPLAUSIBLE_IF_THOUSANDS_P75 &&
            overThousandsLimitShare <= MAX_SHARE_OVER_THOUSANDS_LIMIT;
        if (contradicted) report.overrodeDate += 1;
        scaleByAccession.set(accession, contradicted ? !byDate : byDate);
        sourceByAccession.set(accession, "median");
      }

      // Commit this batch's settled `scaleByAccession` verdicts into the peer
      // pool so later batches compare against decided dollar prices rather than
      // raw date priors.
      for (let i = batchStart; i < batchEnd; i += 1) {
        const filing = periodFilings[i]!;
        const decidedScale = scaleByAccession.get(filing.accession);
        if (decidedScale !== undefined) recordPeerObservation(filing, decidedScale);
      }

      batchStart = batchEnd;
    }
  }

  for (const holding of rows.holdings as ThirteenFHoldingRow[]) {
    if (holding.value === null || holding.value === undefined) continue;
    if (isAlreadyNormalized(holding)) {
      report.untouched += 1;
      continue;
    }
    const scale = scaleByAccession.get(holding.accession);
    if (scale === undefined) {
      holding.valueUnitSource = "unknown";
      report.unresolvedFilingDate += 1;
      continue;
    }
    holding.valueUnitSource = sourceByAccession.get(holding.accession) ?? "unknown";
    if (scale) {
      holding.value = holding.value * THOUSANDS_TO_DOLLARS;
      report.scaled += 1;
    } else {
      report.untouched += 1;
    }
  }
  return report;
}

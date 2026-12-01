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
/** Distinct accessions holding a CUSIP required before peer median can anchor its dollar price. */
const MIN_PEER_ACCESSIONS = 3;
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

function filingDatesByAccession(filings: readonly ThirteenFFilingRow[]): Map<string, string> {
  const byAccession = new Map<string, string>();
  for (const filing of filings) {
    if (!byAccession.has(filing.accession)) byAccession.set(filing.accession, filing.filingDate);
  }
  return byAccession;
}

/**
 * Rewrite `value` to whole dollars in place, for a freshly parsed dataset.
 *
 * NOT idempotent: a second pass scales by a million. Call it once per parse of
 * a raw archive, never against rows read back from a published shard — which is
 * why the repair republish uses `--rebuild` instead of merging.
 */
export function normalizeThirteenFValuesToDollars(
  rows: ThirteenFDatasetRows,
): ValueNormalizationReport {
  const filingDates = filingDatesByAccession(rows.filings);
  const report: ValueNormalizationReport = {
    scaled: 0,
    untouched: 0,
    unresolvedFilingDate: 0,
    overrodeDate: 0,
    decidedByDateAlone: 0,
  };

  // Only ordinary common-share rows: principal amounts, options, and warrants
  // are not common-share counts/prices and would poison the median.
  const impliedPrices = new Map<string, number[]>();
  const accessionCusipPrices = new Map<string, Map<string, number[]>>();
  for (const holding of rows.holdings as ThirteenFHoldingRow[]) {
    if (!isOrdinaryShareHolding(holding)) continue;
    const impliedPrice = holding.value! / holding.sharesAmount!;
    const prices = impliedPrices.get(holding.accession) ?? [];
    prices.push(impliedPrice);
    impliedPrices.set(holding.accession, prices);

    if (holding.cusip && holding.cusip !== PLACEHOLDER_CUSIP && filingDates.has(holding.accession)) {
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

  // Date-prior dollar price per CUSIP across distinct filings in the dataset.
  // When >= 3 filings hold a CUSIP, its median across peers settles penny-stock
  // books vs thousands-misreports cleanly in O(N log N) total.
  const peerPricesByCusip = new Map<string, number[]>();
  const filingCusipMedians = new Map<string, Map<string, number>>();
  for (const [accession, byCusip] of accessionCusipPrices) {
    const filingDate = filingDates.get(accession);
    if (!filingDate) continue;
    const byDate = reportsValueInThousands(filingDate);
    const medians = new Map<string, number>();
    for (const [cusip, list] of byCusip) {
      const rawMedian = median(list);
      if (rawMedian === null) continue;
      medians.set(cusip, rawMedian);
      const dollarPrior = byDate ? rawMedian * THOUSANDS_TO_DOLLARS : rawMedian;
      const peers = peerPricesByCusip.get(cusip) ?? [];
      peers.push(dollarPrior);
      peerPricesByCusip.set(cusip, peers);
    }
    filingCusipMedians.set(accession, medians);
  }
  const peerMedianByCusip = new Map<string, number>();
  for (const [cusip, peers] of peerPricesByCusip) {
    if (peers.length < MIN_PEER_ACCESSIONS) continue;
    const peerMedian = median(peers);
    if (peerMedian !== null && peerMedian > 0) peerMedianByCusip.set(cusip, peerMedian);
  }

  const scaleByAccession = new Map<string, boolean>();
  const sourceByAccession = new Map<string, string>();
  for (const [accession, filingDate] of filingDates) {
    const byDate = reportsValueInThousands(filingDate);
    const cusipMedians = filingCusipMedians.get(accession);
    if (cusipMedians && peerMedianByCusip.size > 0) {
      const ratios: number[] = [];
      for (const [cusip, rawPrice] of cusipMedians) {
        const peerDollar = peerMedianByCusip.get(cusip);
        if (peerDollar !== undefined) ratios.push(rawPrice / peerDollar);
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

  for (const holding of rows.holdings as ThirteenFHoldingRow[]) {
    if (holding.value === null || holding.value === undefined) continue;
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

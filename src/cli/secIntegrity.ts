#!/usr/bin/env node
/**
 * Integrity audit over archived raw quarters: re-parse every raw ZIP (never
 * the backfill's own counts), run the window checks, and account
 * cross-window structure — filing-date boundaries for Form 3/4/5 (expected
 * disjoint), accession unions for 13F (structural overlap expected).
 *
 * DRY RUN by default: prints the report, writes nothing. `--run` writes the
 * report JSON next to the round receipts.
 *
 * Usage:
 *   node dist/cli/secIntegrity.js --dataset form345 --round backfill-2026-09-22-form345 --run
 */
import { FileDataStore } from "../backfill/adapters/filesystem";
import { S3DataStore } from "../backfill/adapters/s3-data-store";
import { createReceiptStore } from "../backfill/receipts";
import type { DataStore } from "../backfill/ports";
import { parseForm345Dataset } from "../extraction/form345Dataset";
import { parseThirteenFDataset } from "../extraction/infoTable";
import { checkHoldingsWindow, type HoldingsWindowIntegrity } from "../integrity/holdingsChecks";
import { checkInsiderWindow, type InsiderWindowIntegrity } from "../integrity/insiderChecks";

const INTEGRITY_VALUE_FLAGS = new Set([
  "--dataset",
  "--store",
  "--round",
  "--max-windows",
  "--fs-root",
  "--tigris-bucket",
  "--tigris-endpoint",
  "--tigris-prefix",
]);

function requireFlagValue(flagName: string, rawValue: string | undefined): string {
  if (rawValue === undefined || rawValue.trim() === "") {
    throw new Error(`${flagName} requires a non-empty value`);
  }
  return rawValue;
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | null {
  const value = env[name]?.trim();
  return value ? value : null;
}

export interface IntegrityCliOptions {
  dataset: "form345" | "form13f";
  store: "tigris" | "fs";
  roundId: string;
  run: boolean;
  maxWindows: number | null;
  fsRoot: string;
  tigrisBucket: string;
  tigrisEndpoint: string;
  tigrisPrefix: string;
}

export interface IntegrityReport {
  dataset: "form345" | "form13f";
  roundId: string;
  windows: number;
  totalFilings: number;
  totalRows: number;
  distinctAccessions: number | null;
  multiWindowAccessions: number;
  boundaryOverlaps: string[];
  unreceiptedRaw: string[];
  insider: {
    duplicateFilingKeys: string[];
    orphanTransactions: number;
    transactionCodes: Record<string, number>;
    futureDatedTransactions: number;
    nullTickerTransactions: number;
    nullSharesTransactions: number;
    negativeAmounts: number;
    amendmentsWithoutOriginalDate: number;
  } | null;
  holdings: {
    duplicateHoldingKeys: string[];
    orphanHoldings: number;
    submissionTypes: Record<string, number>;
    noticeFilingsWithHoldings: number;
    nullManagerFilings: number;
    nullIssuerHoldings: number;
    zeroPositionHoldings: number;
    placeholderCusips: number;
    figiCoverage: number;
    putCall: Record<string, number>;
  } | null;
}

export function parseIntegrityOptions(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): IntegrityCliOptions {
  let datasetRaw: string | undefined;
  let storeRaw: string | undefined;
  let roundRaw: string | undefined;
  let maxWindowsRaw: string | undefined;
  let fsRootRaw: string | undefined;
  let tigrisBucketRaw: string | undefined;
  let tigrisEndpointRaw: string | undefined;
  let tigrisPrefixRaw: string | undefined;
  let run = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) continue;

    if (!token.startsWith("-")) {
      throw new Error(`unexpected argument: ${token}`);
    }

    const eqIndex = token.indexOf("=");
    const flagName = eqIndex >= 0 ? token.slice(0, eqIndex) : token;
    const inlineValue = eqIndex >= 0 ? token.slice(eqIndex + 1) : undefined;

    if (flagName === "--run") {
      if (inlineValue !== undefined) {
        throw new Error("--run does not take a value");
      }
      run = true;
      continue;
    }

    if (!INTEGRITY_VALUE_FLAGS.has(flagName)) {
      throw new Error(`unknown option: ${flagName}`);
    }

    let rawValue: string | undefined;
    if (inlineValue !== undefined) {
      rawValue = inlineValue;
    } else {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--") && next !== "-h") {
        rawValue = next;
        i += 1;
      }
    }

    const value = requireFlagValue(flagName, rawValue);
    switch (flagName) {
      case "--dataset":
        datasetRaw = value;
        break;
      case "--store":
        storeRaw = value;
        break;
      case "--round":
        roundRaw = value;
        break;
      case "--max-windows":
        maxWindowsRaw = value;
        break;
      case "--fs-root":
        fsRootRaw = value;
        break;
      case "--tigris-bucket":
        tigrisBucketRaw = value;
        break;
      case "--tigris-endpoint":
        tigrisEndpointRaw = value;
        break;
      case "--tigris-prefix":
        tigrisPrefixRaw = value;
        break;
    }
  }

  if (datasetRaw !== "form345" && datasetRaw !== "form13f") {
    throw new Error("--dataset must be form345 or form13f");
  }
  const store = storeRaw ?? "tigris";
  if (store !== "tigris" && store !== "fs") {
    throw new Error("--store must be tigris or fs");
  }
  const roundId = roundRaw?.trim() ?? "";
  if (!roundId) {
    throw new Error("--round is required (receipts to cross-check)");
  }

  let maxWindows: number | null = null;
  if (maxWindowsRaw !== undefined) {
    const trimmed = maxWindowsRaw.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(`--max-windows must be a positive integer, got "${maxWindowsRaw}"`);
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new Error(`--max-windows must be a positive integer, got "${maxWindowsRaw}"`);
    }
    maxWindows = parsed;
  }

  const tigrisBucket =
    tigrisBucketRaw?.trim() ||
    envValue(env, "TIGRIS_BUCKET") ||
    envValue(env, "S3_BUCKET") ||
    "";
  if (store === "tigris" && !tigrisBucket) {
    throw new Error(
      "--store tigris requires a bucket; pass --tigris-bucket <bucket> or set TIGRIS_BUCKET (or use --store fs)"
    );
  }
  return {
    dataset: datasetRaw,
    store,
    roundId,
    run,
    maxWindows,
    fsRoot: fsRootRaw ?? "/tmp/sec-backfill",
    tigrisBucket,
    tigrisEndpoint:
      tigrisEndpointRaw?.trim() ||
      envValue(env, "TIGRIS_ENDPOINT") ||
      envValue(env, "S3_ENDPOINT") ||
      "https://fly.storage.tigris.dev",
    tigrisPrefix:
      tigrisPrefixRaw?.trim() ||
      envValue(env, "TIGRIS_PREFIX") ||
      "sec-ownership",
  };
}

/**
 * Returns human-readable descriptions of structural integrity violations in an
 * audit report. Measured SEC data quirks that are intentionally preserved
 * verbatim (e.g. future-dated transactions, null tickers, 13F-NT with holdings,
 * placeholder CUSIPs) are reported for visibility and do not fail the gate.
 */
export function integrityViolations(report: IntegrityReport): string[] {
  const violations: string[] = [];
  if (report.boundaryOverlaps.length > 0) {
    violations.push(`boundary overlaps detected (${report.boundaryOverlaps.length})`);
  }
  if (report.unreceiptedRaw.length > 0) {
    violations.push(`unreceipted raw windows detected (${report.unreceiptedRaw.length})`);
  }
  if (report.insider) {
    if (report.insider.duplicateFilingKeys.length > 0) {
      violations.push(`duplicate insider filing keys detected (${report.insider.duplicateFilingKeys.length})`);
    }
    if (report.insider.orphanTransactions > 0) {
      violations.push(`orphan insider transactions detected (${report.insider.orphanTransactions})`);
    }
    if (report.insider.negativeAmounts > 0) {
      violations.push(`negative insider transaction amounts detected (${report.insider.negativeAmounts})`);
    }
  }
  if (report.holdings) {
    if (report.holdings.duplicateHoldingKeys.length > 0) {
      violations.push(`duplicate 13F holding keys detected (${report.holdings.duplicateHoldingKeys.length})`);
    }
    if (report.holdings.orphanHoldings > 0) {
      violations.push(`orphan 13F holdings detected (${report.holdings.orphanHoldings})`);
    }
  }
  return violations;
}

/**
 * The label is the path segment between the raw prefix and the content hash —
 * opaque to this runner, so a new naming era can never silently drop windows
 * again (the classic-`2013q2_form13f` stems did not match the old regex and 43
 * windows audited as 11 with no error).
 */
function labelFromKey(key: string, rawPrefix: string): string | null {
  if (!key.startsWith(`${rawPrefix}/`)) return null;
  const rest = key.slice(rawPrefix.length + 1);
  const slash = rest.indexOf("/");
  if (slash < 0) return null;
  const label = rest.slice(0, slash);
  if (!label || label.includes("..")) return null;
  return label;
}

export async function runIntegrityAudit(
  options: IntegrityCliOptions,
  storeOverride?: DataStore,
): Promise<{ report: IntegrityReport; violations: string[] }> {
  const { dataset, roundId, run, maxWindows } = options;
  const store: DataStore =
    storeOverride ??
    (options.store === "fs"
      ? new FileDataStore(options.fsRoot)
      : new S3DataStore({
          bucket: options.tigrisBucket,
          endpoint: options.tigrisEndpoint,
          region: "auto",
          keyPrefix: options.tigrisPrefix,
        }));

  const rawPrefix = dataset === "form345" ? "raw/sec345/datasets" : "raw/sec13f/datasets";
  const rawObjects = await store.list(rawPrefix);
  const byLabel = new Map<string, string>();
  for (const object of rawObjects) {
    const label = labelFromKey(object.key, rawPrefix);
    if (label && !byLabel.has(label)) byLabel.set(label, object.key);
  }
  let labels = [...byLabel.keys()].sort();
  if (maxWindows !== null) labels = labels.slice(0, maxWindows);

  const receipts = createReceiptStore({ store, root: "rounds", roundId });
  const finished = await receipts.finished();
  if (maxWindows === null) {
    // Every receipted window must have raw present: a silent subset audit is
    // how 43 windows once passed as 11. Fail here, not in the methodology.
    const receiptLabels = new Set(
      [...finished].map((identity) => identity.slice(identity.indexOf(":") + 1)).filter(Boolean)
    );
    const uncovered = [...receiptLabels].filter((label) => !byLabel.has(label as string));
    if (uncovered.length > 0) {
      throw new Error(
        `raw archive is missing ${uncovered.length} receipted windows, e.g. ${uncovered.slice(0, 3).join(", ")}`
      );
    }
  }

  let totalFilings = 0;
  let totalRows = 0;
  const insiderReports: InsiderWindowIntegrity[] = [];
  const holdingsReports: HoldingsWindowIntegrity[] = [];
  const unreceipted: string[] = [];
  for (const label of labels) {
    const key = byLabel.get(label) as string;
    const zip = await store.get(key);
    if (dataset === "form345") {
      const rows = await parseForm345Dataset(zip, key);
      insiderReports.push(checkInsiderWindow(label, rows));
      totalFilings += rows.filings.length;
      totalRows += rows.transactions.length;
    } else {
      const rows = await parseThirteenFDataset(zip, key);
      holdingsReports.push(checkHoldingsWindow(label, rows));
      totalFilings += rows.filings.length;
      totalRows += rows.holdings.length;
    }
    const identity = `${dataset === "form345" ? "form345" : "form13f"}:${label}`;
    if (!finished.has(identity)) unreceipted.push(identity);
    console.log(`  audited ${label}`);
  }

  // Cross-window structure.
  const boundaries = insiderReports
    .map((r) => ({ label: r.label, ...r.filingDateRange }))
    .sort((a, b) => (a.min ?? "").localeCompare(b.min ?? ""));
  const boundaryOverlaps: string[] = [];
  for (let i = 1; i < boundaries.length; i++) {
    const prev = boundaries[i - 1];
    const curr = boundaries[i];
    if (prev && curr && prev.max && curr.min && curr.min <= prev.max) {
      boundaryOverlaps.push(`${prev.label}[${prev.max}] x ${curr.label}[${curr.min}]`);
    }
  }
  const windowsByAccession = new Map<string, string[]>();
  for (const report of holdingsReports) {
    for (const accession of report.accessions) {
      const list = windowsByAccession.get(accession) ?? [];
      list.push(report.label);
      windowsByAccession.set(accession, list);
    }
  }
  let multiWindowAccessions = 0;
  for (const windows of windowsByAccession.values()) {
    if (windows.length > 1) multiWindowAccessions += 1;
  }

  const sum = <T extends object>(reports: T[], pick: (r: T) => number): number =>
    reports.reduce((total, r) => total + pick(r), 0);
  const mergeCodes = <T extends object>(reports: T[], pick: (r: T) => Record<string, number>): Record<string, number> => {
    const merged: Record<string, number> = {};
    for (const report of reports) {
      for (const [code, count] of Object.entries(pick(report))) merged[code] = (merged[code] ?? 0) + count;
    }
    return merged;
  };

  const report: IntegrityReport = {
    dataset,
    roundId,
    windows: labels.length,
    totalFilings,
    totalRows,
    distinctAccessions: dataset === "form13f" ? windowsByAccession.size : null,
    multiWindowAccessions,
    boundaryOverlaps,
    unreceiptedRaw: unreceipted,
    insider:
      dataset === "form345"
        ? {
            duplicateFilingKeys: insiderReports.flatMap((r) => r.duplicateFilingKeys).slice(0, 20),
            orphanTransactions: sum(insiderReports, (r) => r.orphanTransactions),
            transactionCodes: mergeCodes(insiderReports, (r) => r.transactionCodes),
            futureDatedTransactions: sum(insiderReports, (r) => r.futureDatedTransactions),
            nullTickerTransactions: sum(insiderReports, (r) => r.nullTickerTransactions),
            nullSharesTransactions: sum(insiderReports, (r) => r.nullSharesTransactions),
            negativeAmounts: sum(insiderReports, (r) => r.negativeAmounts),
            amendmentsWithoutOriginalDate: sum(insiderReports, (r) => r.amendmentsWithoutOriginalDate),
          }
        : null,
    holdings:
      dataset === "form13f"
        ? {
            duplicateHoldingKeys: holdingsReports.flatMap((r) => r.duplicateHoldingKeys).slice(0, 20),
            orphanHoldings: sum(holdingsReports, (r) => r.orphanHoldings),
            submissionTypes: mergeCodes(holdingsReports, (r) => r.submissionTypes),
            noticeFilingsWithHoldings: sum(holdingsReports, (r) => r.noticeFilingsWithHoldings),
            nullManagerFilings: sum(holdingsReports, (r) => r.nullManagerFilings),
            nullIssuerHoldings: sum(holdingsReports, (r) => r.nullIssuerHoldings),
            zeroPositionHoldings: sum(holdingsReports, (r) => r.zeroPositionHoldings),
            placeholderCusips: sum(holdingsReports, (r) => r.placeholderCusips),
            figiCoverage: sum(holdingsReports, (r) => r.figiCoverage),
            putCall: mergeCodes(holdingsReports, (r) => r.putCall),
          }
        : null,
  };

  console.log(JSON.stringify(report, null, 1));
  if (run) {
    // Reports live OUTSIDE the round receipts prefix: a report under rounds/
    // parses as a receipt identity and pollutes finished()/all().
    const key = `reports/${roundId}/integrity-${dataset}.json`;
    await store.put(key, Buffer.from(JSON.stringify(report)), { contentType: "application/json" });
    console.log(`wrote ${key}`);
  } else {
    console.log("(DRY RUN — report not written)");
  }

  const violations = integrityViolations(report);
  return { report, violations };
}

export async function runIntegrityCli(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  storeOverride?: DataStore,
): Promise<{ report: IntegrityReport; violations: string[] }> {
  const options = parseIntegrityOptions(argv, env);
  const result = await runIntegrityAudit(options, storeOverride);
  if (result.violations.length > 0) {
    console.error(`integrity check failed: ${result.violations.join("; ")}`);
    process.exitCode = 1;
  }
  return result;
}

async function main(): Promise<void> {
  await runIntegrityCli(process.argv.slice(2));
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}

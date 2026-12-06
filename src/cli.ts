#!/usr/bin/env node
/**
 * The package's front door.
 *
 *   npx sec-ownership-disclosures download --sqlite
 *
 * Two ways in, and they answer different questions. `download` fetches the
 * published dataset and, with `--sqlite`, leaves a database you can query in
 * one command — no SEC credentials, no twenty-year backfill, no model or OCR
 * keys. `backfill`, `integrity` and `lags` build and audit your own lake from
 * the official sources; they live in their own executables because they take
 * many more flags.
 */
import { resolve } from "node:path";

import {
  PUBLIC_SEC_OWNERSHIP_DATASET,
  SEC_OWNERSHIP_DATASET_TABLES,
  downloadSecOwnershipDataset,
  type SecOwnershipTable,
} from "./dataset/download";
import { materializeSecOwnershipSqlite } from "./dataset/sqlite";

const USAGE = `sec-ownership-disclosures

  download [options]   Download the published dataset (${PUBLIC_SEC_OWNERSHIP_DATASET})

    --out <dir>        Where to put it (default ./sec-ownership-data)
    --table <name>     One of: ${SEC_OWNERSHIP_DATASET_TABLES.join(", ")}
    --year <YYYY>      One year only
    --sqlite [path]    Also build a SQLite database (default <out>/sec-ownership.db)
    --revision <ref>   Dataset revision (default main)

  Build your own lake from official SEC sources instead:

    npx sec-backfill --dataset form345 --from 2006q1 --to 2026q1 --run
    npx sec-integrity --dataset form345 --round <round>
    npx sec-lags --round <round>
`;

export interface DownloadCliOptions {
  help: boolean;
  destination: string;
  table?: SecOwnershipTable | undefined;
  year?: number | undefined;
  revision?: string | undefined;
  sqlite: boolean;
  sqlitePath?: string | undefined;
}

const VALUE_FLAGS = new Set(["--out", "--table", "--year", "--revision"]);

function requireFlagValue(flagName: string, rawValue: string | undefined): string {
  if (rawValue === undefined || rawValue.trim() === "") {
    throw new Error(`${flagName} requires a non-empty value`);
  }
  return rawValue;
}

export function parseDownloadArgs(args: readonly string[]): DownloadCliOptions {
  let outRaw: string | undefined;
  let tableRaw: string | undefined;
  let yearRaw: string | undefined;
  let revisionRaw: string | undefined;
  let sqlite = false;
  let sqlitePathRaw: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === undefined) continue;

    if (token === "--help" || token === "-h") {
      return {
        help: true,
        destination: resolve("./sec-ownership-data"),
        sqlite: false,
      };
    }

    if (!token.startsWith("-")) {
      throw new Error(`unexpected argument: ${token}`);
    }

    const eqIndex = token.indexOf("=");
    const flagName = eqIndex >= 0 ? token.slice(0, eqIndex) : token;
    const inlineValue = eqIndex >= 0 ? token.slice(eqIndex + 1) : undefined;

    if (flagName === "--sqlite") {
      sqlite = true;
      if (inlineValue !== undefined) {
        sqlitePathRaw = requireFlagValue("--sqlite", inlineValue);
      } else {
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          if (next.trim() === "") {
            throw new Error("--sqlite requires a non-empty path");
          }
          sqlitePathRaw = next;
          i += 1;
        }
      }
      continue;
    }

    if (!VALUE_FLAGS.has(flagName)) {
      throw new Error(`unknown option: ${flagName}`);
    }

    let rawValue: string | undefined;
    if (inlineValue !== undefined) {
      rawValue = inlineValue;
    } else {
      const next = args[i + 1];
      if (next === "-h" || next === "--help") {
        return {
          help: true,
          destination: resolve("./sec-ownership-data"),
          sqlite: false,
        };
      }
      if (next !== undefined && !next.startsWith("--") && next !== "-h") {
        rawValue = next;
        i += 1;
      }
    }
    const value = requireFlagValue(flagName, rawValue);
    switch (flagName) {
      case "--out":
        outRaw = value;
        break;
      case "--table":
        tableRaw = value;
        break;
      case "--year":
        yearRaw = value;
        break;
      case "--revision":
        revisionRaw = value;
        break;
    }
  }

  let table: SecOwnershipTable | undefined;
  if (tableRaw !== undefined) {
    if (!(SEC_OWNERSHIP_DATASET_TABLES as readonly string[]).includes(tableRaw)) {
      throw new Error(`--table must be one of: ${SEC_OWNERSHIP_DATASET_TABLES.join(", ")}`);
    }
    table = tableRaw as SecOwnershipTable;
  }

  let year: number | undefined;
  if (yearRaw !== undefined) {
    if (!/^\d{4}$/.test(yearRaw)) {
      throw new Error(`--year must be a four-digit year (1900-9999), got "${yearRaw}"`);
    }
    const parsedYear = Number(yearRaw);
    if (!Number.isInteger(parsedYear) || parsedYear < 1900 || parsedYear > 9999) {
      throw new Error(`--year must be a four-digit year (1900-9999), got "${yearRaw}"`);
    }
    year = parsedYear;
  }

  const destination = resolve(outRaw ?? "./sec-ownership-data");
  return {
    help: false,
    destination,
    table,
    year,
    revision: revisionRaw,
    sqlite,
    sqlitePath: sqlitePathRaw !== undefined ? resolve(sqlitePathRaw) : undefined,
  };
}

async function download(args: readonly string[]): Promise<void> {
  const options = parseDownloadArgs(args);
  if (options.help) {
    console.log(USAGE);
    return;
  }

  const { destination, table, year, revision, sqlite, sqlitePath } = options;

  const result = await downloadSecOwnershipDataset({
    destination,
    table,
    year,
    revision,
    onSnapshot: (snapshot) => {
      const tables = Object.entries(snapshot.tables)
        .map(([name, entry]) => `${name} ${entry!.rows.toLocaleString("en-US")} rows`)
        .join(" · ");
      console.log(`${snapshot.dataset} generated ${snapshot.generatedAt}`);
      console.log(`  ${tables}`);
    },
    onPlan: (plan) => {
      console.log(
        `  ${plan.files} files, ${(plan.requiredBytes / 1e9).toFixed(2)} GB into ${plan.destination}`
      );
    },
    onProgress: (message) => console.log(`  ${message}`),
  });

  console.log(
    `\nDownloaded ${result.downloadedFiles}, reused ${result.reusedFiles} ` +
      `(${(result.bytes / 1e9).toFixed(2)} GB) in ${result.destination}`
  );

  if (!sqlite) {
    console.log("\nPass --sqlite to build a queryable database from these files.");
    return;
  }

  const databasePath = sqlitePath ?? resolve(`${result.destination}/sec-ownership.db`);
  console.log(`\nBuilding ${databasePath} ...`);
  const built = await materializeSecOwnershipSqlite({
    datasetDirectory: result.destination,
    databasePath,
    snapshot: result.snapshot,
    // The same narrowing the download just used, so the build reads the files
    // that were actually fetched rather than every file in the snapshot.
    selection: { table, year },
    onProgress: (message) => process.stdout.write(`\r  ${message.padEnd(60)}`),
  });
  const rows = built.tables.map((entry) => `${entry.table} ${entry.rows.toLocaleString("en-US")}`).join(" · ");
  console.log(`\n\n${built.database} (${(built.bytes / 1e9).toFixed(2)} GB)\n  ${rows}`);
  console.log(`\nQuery it:\n  sqlite3 ${built.database} "SELECT transactionCode, count(*) FROM insider_transactions GROUP BY 1 ORDER BY 2 DESC LIMIT 5"`);
}

export async function runCli(argv: readonly string[]): Promise<void> {
  const command = argv[0];
  if (!command || command === "help" || command === "--help" || command === "-h") {
    console.log(USAGE);
    return;
  }
  if (command === "download") return download(argv.slice(1));
  console.error(`unknown command: ${command}\n`);
  console.log(USAGE);
  process.exitCode = 1;
}

if (require.main === module) {
  runCli(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}

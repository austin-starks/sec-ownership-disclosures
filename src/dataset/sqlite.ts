/**
 * Turn the downloaded Parquet files into one queryable SQLite database.
 *
 * SQLite comes from `node:sqlite` (Node 22.5+) and Parquet from `hyparquet`, so
 * nothing here needs a native build step: `npx` works on a laptop with no
 * toolchain. Each column gets the SQLite type of its lake type: booleans are
 * INTEGER 0/1, doubles REAL, and identifiers, dates and timestamps TEXT, so
 * `WHERE isOfficer = 1` and `WHERE shares > 1000` compare as numbers and CIKs
 * and CUSIPs keep their leading zeros. Dates are `YYYY-MM-DD` and timestamps
 * full ISO strings, so `WHERE filingDate = '2024-03-15'` and
 * `WHERE availableAt <= '2024-01-01'` do what they look like they do. A column
 * the package does not declare has no type, so each value keeps the type it
 * was bound with.
 */
import { link, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { THIRTEEN_F_FILINGS_COLUMNS, THIRTEEN_F_HOLDINGS_COLUMNS } from "../lake/holdingsTables";
import { INSIDER_FILINGS_COLUMNS, INSIDER_TRANSACTIONS_COLUMNS } from "../lake/insiderLakeTables";
import { insiderFilingCeoColumnsFromShard } from "../lake/insiderShardRows";
import { SEC_OWNERSHIP_DATASET_TABLES, selectDatasetFiles } from "./download";
import type {
  DatasetFile,
  DatasetSelection,
  SecOwnershipDatasetSnapshot,
  SecOwnershipTable,
} from "./download";

const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const MAX_BUSY_TIMEOUT_MS = 2_147_483_647;
const LINK_FALLBACK_CODES = new Set(["EEXIST", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM", "EMLINK"]);
const RECOVERY_SUFFIXES = ["-wal", "-shm", "-journal"] as const;
const INDEXED_COLUMNS: ReadonlyArray<readonly [column: string, suffix: string]> = [
  ["availableAt", "available_at"],
  ["issuerCik", "issuer_cik"],
  ["accession", "accession"],
  ["cusip", "cusip"],
];

export interface MaterializeSecOwnershipSqliteOptions {
  datasetDirectory: string;
  databasePath: string;
  snapshot: SecOwnershipDatasetSnapshot;
  /**
   * The same narrowing the download used. Omit it only when the whole dataset
   * is on disk — a build that walks the full snapshot after a filtered
   * download reads a file that was never fetched and dies partway through.
   */
  selection?: DatasetSelection;
  /** SQLite busy timeout in milliseconds when refreshing an existing database (default: 5000). */
  busyTimeoutMs?: number;
  /** Overridable for tests, so the suite never needs a real Parquet file. */
  readParquetFile?: (path: string) => Promise<readonly Record<string, unknown>[]>;
  onProgress?: (message: string) => void;
}

export interface MaterializedSecOwnershipSqlite {
  database: string;
  tables: Array<{ table: SecOwnershipTable; rows: number }>;
  bytes: number;
}

enum SqliteColumnType {
  Integer = "INTEGER",
  Real = "REAL",
  Text = "TEXT",
}

/** The lake's declared column types, from the same maps the Parquet writer uses. */
const LAKE_COLUMN_TYPES: Record<SecOwnershipTable, Readonly<Record<string, string>>> = {
  insider_filings: INSIDER_FILINGS_COLUMNS,
  insider_transactions: INSIDER_TRANSACTIONS_COLUMNS,
  institutional_filings: THIRTEEN_F_FILINGS_COLUMNS,
  institutional_holdings: THIRTEEN_F_HOLDINGS_COLUMNS,
};

/**
 * The columns each table is created with, derived directly from the lake's
 * Parquet column maps so even zero-row materialized tables preserve full
 * Parquet schema parity (including `resolvedTicker`, `valueUnitSource`,
 * `totalValue`, etc.). Any extra column first seen in a later Parquet file is
 * still added with `ALTER TABLE ADD COLUMN`.
 */
const DECLARED_COLUMNS: Record<SecOwnershipTable, readonly string[]> = {
  insider_filings: Object.keys(LAKE_COLUMN_TYPES.insider_filings),
  insider_transactions: Object.keys(LAKE_COLUMN_TYPES.insider_transactions),
  institutional_filings: Object.keys(LAKE_COLUMN_TYPES.institutional_filings),
  institutional_holdings: Object.keys(LAKE_COLUMN_TYPES.institutional_holdings),
};

const SQLITE_TYPE_OF_LAKE_TYPE: Readonly<Record<string, SqliteColumnType>> = {
  BOOLEAN: SqliteColumnType.Integer,
  BIGINT: SqliteColumnType.Integer,
  INTEGER: SqliteColumnType.Integer,
  DOUBLE: SqliteColumnType.Real,
  VARCHAR: SqliteColumnType.Text,
  DATE: SqliteColumnType.Text,
  TIMESTAMP: SqliteColumnType.Text,
};

/** The lake type of a column the package declares, or undefined for any other column. */
function lakeTypeOf(table: SecOwnershipTable, column: string): string | undefined {
  const declared = LAKE_COLUMN_TYPES[table];
  return Object.hasOwn(declared, column) ? declared[column] : undefined;
}

/**
 * A declared column takes the SQLite type of its lake type. Any other column is
 * declared with no type, so a column whose first file holds only nulls still
 * stores later numbers as numbers.
 */
function columnDefinition(table: SecOwnershipTable, column: string): string {
  const lakeType = lakeTypeOf(table, column);
  if (lakeType === undefined) return quote(column);
  const sqliteType = SQLITE_TYPE_OF_LAKE_TYPE[lakeType];
  if (!sqliteType) throw new Error(`no SQLite type for ${table}.${column} (${lakeType})`);
  return `${quote(column)} ${sqliteType}`;
}

/**
 * The row as stored. An `insider_filings` row from a year published before
 * `isCeo` existed, or under an earlier rule, gets the current rule's CEO
 * columns, the same decision the shard reader makes.
 */
function storedRow(table: SecOwnershipTable, row: Record<string, unknown>): Record<string, unknown> {
  return table === "insider_filings" ? { ...row, ...insiderFilingCeoColumnsFromShard(row) } : row;
}

function quote(identifier: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier)) {
    throw new Error(`unsafe column name in the dataset: ${identifier}`);
  }
  return `"${identifier}"`;
}

/**
 * SQLite takes null, number, bigint, string and Buffer. node:sqlite binds every
 * JS number as REAL, which a TEXT column stores as "1.0", so booleans and whole
 * numbers bind as bigint and are stored as integers. hyparquet reads DATE and
 * TIMESTAMP as JS Dates: a DATE is written as `YYYY-MM-DD`, a TIMESTAMP as the
 * full ISO string. Everything else is stringified.
 */
function bindable(
  value: unknown,
  lakeType: string | undefined,
  context: string,
): null | number | bigint | string | Uint8Array {
  if (value === null || value === undefined) return null;
  if (lakeType === "DATE" && value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "boolean") return value ? 1n : 0n;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`non-finite number in ${context}: ${String(value)}`);
    }
    return Number.isSafeInteger(value) ? BigInt(value) : value;
  }
  if (typeof value === "bigint" || typeof value === "string") return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return value;
  return JSON.stringify(value);
}

async function defaultReadParquetFile(path: string): Promise<readonly Record<string, unknown>[]> {
  const [{ asyncBufferFromFile, parquetReadObjects }, { compressors }] = await Promise.all([
    import("hyparquet/src/node.js"),
    import("hyparquet-compressors"),
  ]);
  const file = await asyncBufferFromFile(path);
  return (await parquetReadObjects({ file, compressors })) as Record<string, unknown>[];
}

function resolveInsideDirectory(rootDirectory: string, relativePath: string): string {
  if (!relativePath || relativePath.includes("\\") || relativePath.includes("\0")) {
    throw new Error(`${relativePath} resolves outside ${rootDirectory}`);
  }
  const target = resolve(rootDirectory, relativePath);
  const rel = relative(rootDirectory, target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`${relativePath} resolves outside ${rootDirectory}`);
  }
  return target;
}

interface StagedTableSpec {
  table: SecOwnershipTable;
  columns: readonly string[];
  indexes: ReadonlyArray<{ name: string; column: string }>;
  rows: number;
}

async function statIfPresent(path: string) {
  try {
    return await stat(path);
  } catch (error: unknown) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if (code === "ENOENT") return null;
    throw error;
  }
}

async function hasOrphanedRecoveryFiles(database: string): Promise<boolean> {
  const present = await Promise.all(RECOVERY_SUFFIXES.map((suffix) => statIfPresent(`${database}${suffix}`)));
  return present.some(Boolean);
}

/**
 * Refresh an existing destination database in place under SQLite's writer lock.
 *
 * Replacing the file inode or deleting sidecar journals disconnects live WAL
 * readers/writers and can discard committed transactions or user-owned tables.
 * Copying from the finished staging file inside one `BEGIN IMMEDIATE`
 * transaction preserves open readers' snapshots, keeps the same inode, leaves
 * application tables intact, and rolls back cleanly on any failure.
 */
function publishIntoExistingDatabase(
  DatabaseSyncCtor: typeof import("node:sqlite").DatabaseSync,
  database: string,
  stagedPath: string,
  stagedTables: readonly StagedTableSpec[],
  busyTimeoutMs: number,
): void {
  const db = new DatabaseSyncCtor(database);
  let attached = false;
  let inTransaction = false;
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    db.prepare("ATTACH DATABASE ? AS staged").run(stagedPath);
    attached = true;
    db.exec("BEGIN IMMEDIATE");
    inTransaction = true;

    for (const managedTable of SEC_OWNERSHIP_DATASET_TABLES) {
      db.exec(`DROP TABLE IF EXISTS main.${quote(managedTable)}`);
    }
    db.exec(`DROP TABLE IF EXISTS main.${quote("dataset_snapshot")}`);

    for (const spec of stagedTables) {
      db.exec(
        `CREATE TABLE main.${quote(spec.table)} (${spec.columns.map((c) => columnDefinition(spec.table, c)).join(", ")})`,
      );
      db.exec(`INSERT INTO main.${quote(spec.table)} SELECT * FROM staged.${quote(spec.table)}`);
      for (const index of spec.indexes) {
        db.exec(`CREATE INDEX main.${quote(index.name)} ON ${quote(spec.table)} (${quote(index.column)})`);
      }
      const countRow = db
        .prepare(`SELECT COUNT(*) AS count FROM main.${quote(spec.table)}`)
        .get() as { count?: unknown } | undefined;
      if (Number(countRow?.count) !== spec.rows) {
        throw new Error(
          `SQLite row count mismatch for ${spec.table}: expected ${spec.rows}, received ${String(countRow?.count)}`,
        );
      }
    }

    db.exec(
      `CREATE TABLE main.${quote("dataset_snapshot")} (dataset TEXT NOT NULL, generated_at TEXT NOT NULL, schema_version INTEGER NOT NULL)`,
    );
    db.exec(
      `INSERT INTO main.${quote("dataset_snapshot")} SELECT dataset, generated_at, schema_version FROM staged.${quote("dataset_snapshot")}`,
    );

    db.exec("COMMIT");
    inTransaction = false;
  } catch (error) {
    if (inTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Transaction was already rolled back by SQLite.
      }
    }
    throw error;
  } finally {
    if (attached) {
      try {
        db.exec("DETACH DATABASE staged");
      } catch {
        // Closing the connection detaches any attached databases.
      }
    }
    db.close();
  }
}

async function publishDatabase(
  DatabaseSyncCtor: typeof import("node:sqlite").DatabaseSync,
  database: string,
  stagedPath: string,
  stagedTables: readonly StagedTableSpec[],
  busyTimeoutMs: number,
): Promise<void> {
  if (await statIfPresent(database)) {
    publishIntoExistingDatabase(DatabaseSyncCtor, database, stagedPath, stagedTables, busyTimeoutMs);
    return;
  }

  // A journal without its main database may hold the only surviving recovery data.
  if (await hasOrphanedRecoveryFiles(database)) {
    if (await statIfPresent(database)) {
      publishIntoExistingDatabase(DatabaseSyncCtor, database, stagedPath, stagedTables, busyTimeoutMs);
      return;
    }
    throw new Error(`SQLite recovery files exist without their database at ${database}`);
  }

  try {
    await link(stagedPath, database);
  } catch (error: unknown) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (!LINK_FALLBACK_CODES.has(code)) throw error;
    // Another publisher won creation, or the filesystem does not support hard links:
    // publish the complete schema and data in a single destination transaction.
    publishIntoExistingDatabase(DatabaseSyncCtor, database, stagedPath, stagedTables, busyTimeoutMs);
  }
}

export async function materializeSecOwnershipSqlite(
  options: MaterializeSecOwnershipSqliteOptions
): Promise<MaterializedSecOwnershipSqlite> {
  const { DatabaseSync } = await import("node:sqlite");
  const datasetDirectory = resolve(options.datasetDirectory);
  const database = resolve(options.databasePath);
  const readParquet = options.readParquetFile ?? defaultReadParquetFile;
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > MAX_BUSY_TIMEOUT_MS) {
    throw new Error(`busyTimeoutMs must be an integer between 0 and ${MAX_BUSY_TIMEOUT_MS}, got ${busyTimeoutMs}`);
  }

  await mkdir(dirname(database), { recursive: true });
  if (!(await statIfPresent(database)) && (await hasOrphanedRecoveryFiles(database))) {
    throw new Error(`SQLite recovery files exist without their database at ${database}`);
  }

  // Build in a private staging directory beside the target so long Parquet reads
  // never hold a writer lock on an existing database or leave partial files behind.
  const stage = await mkdtemp(`${database}.partial-`);
  const building = join(stage, "snapshot.sqlite");

  const stagedTables: StagedTableSpec[] = [];
  try {
    const db = new DatabaseSync(building);
    let finalized = false;
    try {
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = OFF");

      const selected = selectDatasetFiles(options.snapshot, options.selection ?? {});
      const byTable = new Map<SecOwnershipTable, DatasetFile[]>();
      for (const entry of selected) {
        const bucket = byTable.get(entry.table) ?? [];
        bucket.push(entry.file);
        byTable.set(entry.table, bucket);
      }

      for (const [table, files] of byTable) {
        if (files.length === 0) continue;

        const columns = [...DECLARED_COLUMNS[table]];
        db.exec(
          `CREATE TABLE IF NOT EXISTS ${quote(table)} (${columns.map((c) => columnDefinition(table, c)).join(", ")})`
        );
        let lakeTypes = columns.map((column) => lakeTypeOf(table, column));
        let insert: ReturnType<typeof db.prepare> | null = null;
        let rows = 0;

        for (const file of files) {
          const parquetPath = resolveInsideDirectory(datasetDirectory, file.publicPath);
          const parquetRows = await readParquet(parquetPath);
          const first = parquetRows[0];
          if (!first) continue;

          // Every row of one Parquet file has the same keys; a later year may add one.
          const added = Object.keys(first).filter((key) => !columns.includes(key));
          if (added.length > 0) {
            for (const column of added) {
              db.exec(`ALTER TABLE ${quote(table)} ADD COLUMN ${columnDefinition(table, column)}`);
            }
            columns.push(...added);
            lakeTypes = columns.map((column) => lakeTypeOf(table, column));
            insert = null;
          }
          if (!insert) {
            insert = db.prepare(
              `INSERT INTO ${quote(table)} (${columns.map(quote).join(", ")}) ` +
                `VALUES (${columns.map(() => "?").join(", ")})`
            );
          }

          db.exec("BEGIN");
          try {
            for (const row of parquetRows) {
              const stored = storedRow(table, row);
              insert.run(
                ...columns.map((column, index) => bindable(stored[column], lakeTypes[index], `${table}.${column}`)),
              );
            }
            db.exec("COMMIT");
          } catch (error) {
            try {
              db.exec("ROLLBACK");
            } catch {
              // No active transaction left to roll back.
            }
            throw error;
          }
          rows += parquetRows.length;
          options.onProgress?.(`${table}: ${rows.toLocaleString("en-US")} rows`);
        }

        // The indexes every question starts from: who filed, about which issuer,
        // and what was knowable by a date.
        const indexes: Array<{ name: string; column: string }> = [];
        for (const [column, suffix] of INDEXED_COLUMNS) {
          if (columns.includes(column)) {
            const name = `${table}_${suffix}`;
            db.exec(`CREATE INDEX IF NOT EXISTS ${quote(name)} ON ${quote(table)} (${quote(column)})`);
            indexes.push({ name, column });
          }
        }
        stagedTables.push({ table, columns, indexes, rows });
      }

      db.exec(
        "CREATE TABLE IF NOT EXISTS dataset_snapshot (dataset TEXT NOT NULL, generated_at TEXT NOT NULL, schema_version INTEGER NOT NULL)"
      );
      db.prepare("INSERT INTO dataset_snapshot (dataset, generated_at, schema_version) VALUES (?, ?, ?)").run(
        options.snapshot.dataset,
        options.snapshot.generatedAt,
        options.snapshot.schemaVersion
      );

      // Flush WAL pages into the main file and leave WAL mode so a newly linked
      // database is self-contained without `-wal`/`-shm` sidecars.
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      db.exec("PRAGMA journal_mode = DELETE");
      finalized = true;
    } finally {
      if (!finalized) {
        try {
          db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
          db.exec("PRAGMA journal_mode = DELETE");
        } catch {
          // Best-effort cleanup on an already-failing build.
        }
      }
      db.close();
    }

    await publishDatabase(DatabaseSync, database, building, stagedTables, busyTimeoutMs);
    return {
      database,
      tables: stagedTables.map(({ table, rows }) => ({ table, rows })),
      bytes: (await stat(database)).size,
    };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

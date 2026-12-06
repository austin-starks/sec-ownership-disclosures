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
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, mkdir, mkdtemp, rm, stat, statfs } from "node:fs/promises";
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
const DEFAULT_PARQUET_ROW_CHUNK_SIZE = 50_000;
const SQLITE_PARQUET_EXPANSION_FACTOR = 10;
const MIN_SQLITE_ESTIMATED_BYTES = 64_000_000;
const LINK_FALLBACK_CODES = new Set(["EEXIST", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM", "EMLINK"]);
const RECOVERY_SUFFIXES = ["-wal", "-shm", "-journal"] as const;
const INDEXED_COLUMNS: ReadonlyArray<readonly [column: string, suffix: string]> = [
  ["availableAt", "available_at"],
  ["issuerCik", "issuer_cik"],
  ["accession", "accession"],
  ["cusip", "cusip"],
];

export interface DatasetSqlitePlan {
  database: string;
  estimatedBytes: number;
  availableBytes: number;
  enoughSpace: boolean;
}

export interface ParquetRowSlice {
  rowStart: number;
  rowEnd: number;
}

export interface MaterializeSecOwnershipSqliteOptions {
  datasetDirectory: string;
  databasePath: string;
  snapshot: SecOwnershipDatasetSnapshot;
  /**
   * The same narrowing the download used. Omit it only when the whole dataset
   * is on disk — a build that walks the full snapshot after a filtered
   * download reads a file that was never fetched and dies partway through.
   */
  selection?: DatasetSelection | undefined;
  /** SQLite busy timeout in milliseconds when refreshing an existing database (default: 5000). */
  busyTimeoutMs?: number | undefined;
  /** Verify on-disk Parquet SHA-256 digests against snapshot.json before reading (default: true when reading from disk). */
  verifyChecksums?: boolean | undefined;
  /** Maximum rows decoded per Parquet slice to bound V8 heap usage (default: 50_000). */
  rowChunkSize?: number | undefined;
  /** Overridable for tests, so the suite never needs a real Parquet file. */
  readParquetFile?: ((path: string) => Promise<readonly Record<string, unknown>[]>) | undefined;
  /** Overridable chunked Parquet reader for tests or custom pipelines. */
  readParquetChunks?: ((path: string, chunkSize: number) => AsyncIterable<readonly Record<string, unknown>[]>) | undefined;
  onPlan?: ((plan: DatasetSqlitePlan) => void) | undefined;
  onProgress?: ((message: string) => void) | undefined;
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

/**
 * Plan bounded `[rowStart, rowEnd)` slices for a Parquet file so large 10M+ row
 * shards never materialize all rows into V8 heap at once. Aligns slice
 * boundaries to Parquet row groups when metadata matches `numRows` so no slice
 * decodes across two row groups unnecessarily.
 */
export function planParquetRowSlices(
  numRows: bigint,
  rowGroups: readonly { num_rows: bigint }[],
  chunkSize: number = DEFAULT_PARQUET_ROW_CHUNK_SIZE,
): ParquetRowSlice[] {
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) {
    throw new Error(`rowChunkSize must be a positive safe integer, got ${chunkSize}`);
  }
  if (numRows < 0n || numRows > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`Parquet num_rows out of safe range: ${numRows.toString()}`);
  }
  const totalRows = Number(numRows);
  if (totalRows === 0) return [];

  let groupSum = 0n;
  let groupsValid = rowGroups.length > 0;
  for (const group of rowGroups) {
    if (group.num_rows < 0n) {
      groupsValid = false;
      break;
    }
    groupSum += group.num_rows;
  }

  const slices: ParquetRowSlice[] = [];
  if (groupsValid && groupSum === numRows) {
    let groupStart = 0;
    for (const group of rowGroups) {
      const groupRows = Number(group.num_rows);
      const groupEnd = groupStart + groupRows;
      for (let start = groupStart; start < groupEnd; start += chunkSize) {
        slices.push({ rowStart: start, rowEnd: Math.min(start + chunkSize, groupEnd) });
      }
      groupStart = groupEnd;
    }
    return slices;
  }

  for (let start = 0; start < totalRows; start += chunkSize) {
    slices.push({ rowStart: start, rowEnd: Math.min(start + chunkSize, totalRows) });
  }
  return slices;
}

async function* defaultReadParquetChunks(
  path: string,
  chunkSize: number,
): AsyncGenerator<readonly Record<string, unknown>[]> {
  const [{ asyncBufferFromFile, parquetMetadataAsync, parquetReadObjects }, { compressors }] = await Promise.all([
    import("hyparquet/src/node.js"),
    import("hyparquet-compressors"),
  ]);
  const file = await asyncBufferFromFile(path);
  const metadata = await parquetMetadataAsync(file);
  const slices = planParquetRowSlices(metadata.num_rows, metadata.row_groups, chunkSize);
  for (const { rowStart, rowEnd } of slices) {
    const chunk = (await parquetReadObjects({
      file,
      metadata,
      compressors,
      rowStart,
      rowEnd,
    })) as Record<string, unknown>[];
    if (chunk.length > 0) {
      yield chunk;
    }
  }
}

async function* chunksFromReadParquetFile(
  readParquetFile: (path: string) => Promise<readonly Record<string, unknown>[]>,
  path: string,
  chunkSize: number,
): AsyncGenerator<readonly Record<string, unknown>[]> {
  const allRows = await readParquetFile(path);
  for (let start = 0; start < allRows.length; start += chunkSize) {
    yield allRows.slice(start, start + chunkSize);
  }
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

async function availableBytes(path: string): Promise<number> {
  try {
    const stats = await statfs(path, { bigint: true });
    const bytes = stats.bavail * stats.bsize;
    return bytes > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(bytes);
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * Estimate the SQLite database bytes needed for the selected Parquet shards,
 * accounting for Parquet-to-SQLite decompression and B-tree index expansion.
 */
export function estimateSecOwnershipSqliteBytes(
  snapshot: SecOwnershipDatasetSnapshot,
  selection: DatasetSelection = {},
): number {
  const parquetBytes = selectDatasetFiles(snapshot, selection).reduce((sum, entry) => sum + entry.file.size, 0);
  return Math.max(MIN_SQLITE_ESTIMATED_BYTES, parquetBytes * SQLITE_PARQUET_EXPANSION_FACTOR);
}

/**
 * Preflight disk space before staging or refreshing a SQLite database.
 * Refreshing an existing database requires space for both the staged database
 * and the destination journal/WAL copy while the replacement transaction runs.
 */
export async function secOwnershipSqlitePlan(
  databasePath: string,
  snapshot: SecOwnershipDatasetSnapshot,
  selection: DatasetSelection = {},
): Promise<DatasetSqlitePlan> {
  const database = resolve(databasePath);
  await mkdir(dirname(database), { recursive: true });
  const stagedBytes = estimateSecOwnershipSqliteBytes(snapshot, selection);
  const existingBytes = (await statIfPresent(database))?.size ?? 0;
  const estimatedBytes = existingBytes > 0 ? stagedBytes + Math.max(stagedBytes, existingBytes) : stagedBytes;
  const freeBytes = await availableBytes(dirname(database));
  return {
    database,
    estimatedBytes,
    availableBytes: freeBytes,
    enoughSpace: freeBytes >= estimatedBytes,
  };
}

function assertEnoughSqliteSpace(plan: DatasetSqlitePlan): void {
  if (!plan.enoughSpace) {
    throw new Error(
      `Insufficient disk space for SQLite: ${plan.estimatedBytes} bytes estimated, ` +
        `${plan.availableBytes} bytes available`,
    );
  }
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
  const selection = options.selection ?? {};
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > MAX_BUSY_TIMEOUT_MS) {
    throw new Error(`busyTimeoutMs must be an integer between 0 and ${MAX_BUSY_TIMEOUT_MS}, got ${busyTimeoutMs}`);
  }
  const rowChunkSize = options.rowChunkSize ?? DEFAULT_PARQUET_ROW_CHUNK_SIZE;
  if (!Number.isSafeInteger(rowChunkSize) || rowChunkSize <= 0) {
    throw new Error(`rowChunkSize must be a positive safe integer, got ${rowChunkSize}`);
  }
  const verifyChecksums =
    options.verifyChecksums ?? (options.readParquetFile === undefined && options.readParquetChunks === undefined);
  const readParquetChunks: (path: string, chunkSize: number) => AsyncIterable<readonly Record<string, unknown>[]> =
    options.readParquetChunks ??
    (options.readParquetFile
      ? (path, chunkSize) => chunksFromReadParquetFile(options.readParquetFile!, path, chunkSize)
      : defaultReadParquetChunks);

  const selected = selectDatasetFiles(options.snapshot, selection);
  for (const entry of selected) {
    resolveInsideDirectory(datasetDirectory, entry.file.publicPath);
  }

  await mkdir(dirname(database), { recursive: true });
  if (!(await statIfPresent(database)) && (await hasOrphanedRecoveryFiles(database))) {
    throw new Error(`SQLite recovery files exist without their database at ${database}`);
  }

  const sqlitePlan = await secOwnershipSqlitePlan(database, options.snapshot, selection);
  options.onPlan?.(sqlitePlan);
  assertEnoughSqliteSpace(sqlitePlan);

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

      const byTable = new Map<SecOwnershipTable, DatasetFile[]>();
      for (const entry of selected) {
        const bucket = byTable.get(entry.table) ?? [];
        bucket.push(entry.file);
        byTable.set(entry.table, bucket);
      }

      for (const [table, files] of byTable) {
        if (files.length === 0) continue;

        const columns = [...DECLARED_COLUMNS[table]];
        const knownColumns = new Set<string>(columns);
        db.exec(
          `CREATE TABLE IF NOT EXISTS ${quote(table)} (${columns.map((c) => columnDefinition(table, c)).join(", ")})`
        );
        let lakeTypes = columns.map((column) => lakeTypeOf(table, column));
        let insert: ReturnType<typeof db.prepare> | null = null;
        let rows = 0;

        for (const file of files) {
          const parquetPath = resolveInsideDirectory(datasetDirectory, file.publicPath);
          if (verifyChecksums) {
            const actualSha256 = await sha256File(parquetPath);
            if (actualSha256 !== file.sha256) {
              throw new Error(
                `${file.publicPath} checksum mismatch: expected ${file.sha256}, received ${actualSha256}`,
              );
            }
          }

          for await (const parquetRows of readParquetChunks(parquetPath, rowChunkSize)) {
            if (parquetRows.length === 0) continue;

            // Scan every row in the chunk for newly added columns (e.g. schema
            // evolution or sparse extra columns appearing mid-chunk).
            const added: string[] = [];
            for (const row of parquetRows) {
              for (const key of Object.keys(row)) {
                if (!knownColumns.has(key)) {
                  knownColumns.add(key);
                  added.push(key);
                }
              }
            }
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
        }

        const tableEntry = options.snapshot.tables[table];
        if (tableEntry) {
          const totalTableFiles = tableEntry.manifests.reduce((sum, manifest) => sum + manifest.files.length, 0);
          if (files.length === totalTableFiles) {
            if (rows !== tableEntry.rows) {
              throw new Error(
                `${table} row count mismatch: snapshot declares ${tableEntry.rows}, Parquet contains ${rows}`,
              );
            }
          } else if (rows > tableEntry.rows) {
            throw new Error(
              `${table} row count mismatch: selected Parquet contains ${rows}, exceeding snapshot table total ${tableEntry.rows}`,
            );
          }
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

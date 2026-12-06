/**
 * Download the published SEC ownership dataset from Hugging Face.
 *
 * The dataset root holds `snapshot.json`: every table, every year, every file
 * with its size and sha256. The download is driven by that manifest rather than
 * by listing the repository, so a partial or tampered mirror cannot pass — each
 * file is verified against its digest before it is moved into place, and a file
 * already present with the right digest is reused.
 */
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rename, stat, statfs, unlink, writeFile, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, posix, relative, resolve, sep } from "node:path";

import { parseRetryAfterMs } from "../runtime/nodeHttp";

export const PUBLIC_SEC_OWNERSHIP_DATASET = "austin-starks/sec-ownership-disclosures";
const DEFAULT_REVISION = "main";
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_RETRIES = 3;
const DEFAULT_RETRY_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 30_000;
/** Floor throughput assumed only when a mock/custom response lacks a readable stream. */
const FALLBACK_MIN_BYTES_PER_SECOND = 512 * 1024;

/** Tables the snapshot may carry. A snapshot naming anything else is rejected. */
export const SEC_OWNERSHIP_DATASET_TABLES = [
  "insider_filings",
  "insider_transactions",
  "institutional_filings",
  "institutional_holdings",
] as const;

export type SecOwnershipTable = (typeof SEC_OWNERSHIP_DATASET_TABLES)[number];

export interface DatasetFile {
  publicPath: string;
  size: number;
  sha256: string;
}

export interface DatasetTable {
  rows: number;
  years: number[];
  manifests: Array<{ year: number; files: DatasetFile[] }>;
}

export interface SecOwnershipDatasetSnapshot {
  schemaVersion: number;
  dataset: string;
  generatedAt: string;
  totals: Record<string, number>;
  tables: Partial<Record<SecOwnershipTable, DatasetTable>>;
}

export interface SelectedDatasetFile {
  table: SecOwnershipTable;
  year: number;
  file: DatasetFile;
}

export interface DatasetSelection {
  table?: SecOwnershipTable | undefined;
  year?: number | undefined;
}

/**
 * The files a `--table` / `--year` selection covers.
 *
 * Shared deliberately. The download narrowed by this filter while the SQLite
 * build walked the whole snapshot, so `download --table insider_transactions
 * --year 2024 --sqlite` fetched one file and then died reading
 * `insider_filings/2006.parquet`, which it had never asked for. One selector,
 * both callers, and the two cannot disagree again.
 */
export function selectDatasetFiles(
  snapshot: SecOwnershipDatasetSnapshot,
  selection: DatasetSelection = {},
): SelectedDatasetFile[] {
  const selected: SelectedDatasetFile[] = [];
  for (const [name, entry] of Object.entries(snapshot.tables)) {
    if (selection.table && name !== selection.table) continue;
    for (const manifest of entry!.manifests) {
      if (selection.year !== undefined && manifest.year !== selection.year) continue;
      for (const file of manifest.files) {
        selected.push({ table: name as SecOwnershipTable, year: manifest.year, file });
      }
    }
  }
  return selected;
}

export interface DatasetDownloadPlan {
  destination: string;
  files: number;
  requiredBytes: number;
  availableBytes: number;
  enoughSpace: boolean;
}

export interface DatasetDownloadResult {
  dataset: string;
  destination: string;
  generatedAt: string;
  downloadedFiles: number;
  reusedFiles: number;
  bytes: number;
  snapshot: SecOwnershipDatasetSnapshot;
}

interface DownloadBodyReader {
  read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>;
  cancel?(reason?: unknown): Promise<unknown>;
  releaseLock?(): void;
}

interface DownloadResponse {
  ok: boolean;
  status: number;
  statusText: string;
  headers?: {
    get?(name: string): string | null;
  } | null;
  body?: {
    getReader?: () => DownloadBodyReader;
    cancel?: () => Promise<unknown>;
  } | null;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type DatasetFetcher = (
  url: string,
  init?: { signal?: AbortSignal },
) => Promise<DownloadResponse>;

export interface DownloadSecOwnershipDatasetOptions {
  destination: string;
  /** One table, or every table in the snapshot. */
  table?: SecOwnershipTable | undefined;
  /** One year, or every year the table publishes. */
  year?: number | undefined;
  revision?: string | undefined;
  /** Connection/header and stream-inactivity timeout in milliseconds (default: 120_000). */
  timeoutMs?: number | undefined;
  /** Retry attempts for transient 408/429/5xx/network failures (default: 3). */
  retries?: number | undefined;
  /** Base exponential-backoff delay in milliseconds (default: 500). */
  retryDelayMs?: number | undefined;
  fetcher?: DatasetFetcher;
  onSnapshot?: (snapshot: SecOwnershipDatasetSnapshot) => void | Promise<void>;
  onPlan?: (plan: DatasetDownloadPlan) => void;
  onProgress?: (message: string) => void;
}

function datasetUrl(dataset: string, revision: string, path: string): string {
  const datasetParts = dataset.split("/").map(encodeURIComponent).join("/");
  const pathParts = path.split("/").map(encodeURIComponent).join("/");
  return `https://huggingface.co/datasets/${datasetParts}/resolve/${encodeURIComponent(revision)}/${pathParts}`;
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function string(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${label} must be a non-empty string`);
  return value;
}

function nonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return value;
}

/**
 * A path from the manifest is used to write a local file, so it is checked
 * rather than trusted: inside `data/`, normalized, no absolute prefix and no
 * backslash. Otherwise a crafted snapshot could write outside the destination.
 */
function safePublicPath(value: unknown, label: string): string {
  const path = string(value, label);
  const normalized = posix.normalize(path);
  if (path !== normalized || path.startsWith("/") || !path.startsWith("data/") || path.includes("\\")) {
    throw new Error(`${label} is not a safe dataset path`);
  }
  return path;
}

export function parseSecOwnershipDatasetSnapshot(value: unknown): SecOwnershipDatasetSnapshot {
  const root = object(value, "snapshot");
  const rawTables = object(root.tables, "snapshot.tables");
  const tables: Partial<Record<SecOwnershipTable, DatasetTable>> = {};
  for (const [tableName, rawTable] of Object.entries(rawTables)) {
    if (!(SEC_OWNERSHIP_DATASET_TABLES as readonly string[]).includes(tableName)) {
      throw new Error(`snapshot.tables names an unknown table: ${tableName}`);
    }
    const table = object(rawTable, `snapshot.tables.${tableName}`);
    if (!Array.isArray(table.years) || !Array.isArray(table.manifests)) {
      throw new Error(`snapshot.tables.${tableName} is missing years or manifests`);
    }
    const years = table.years.map((year, index) => nonNegativeInteger(year, `${tableName}.years[${index}]`));
    const manifests = table.manifests.map((rawManifest, manifestIndex) => {
      const manifest = object(rawManifest, `${tableName}.manifests[${manifestIndex}]`);
      const year = nonNegativeInteger(manifest.year, `${tableName}.manifests[${manifestIndex}].year`);
      if (!Array.isArray(manifest.files)) {
        throw new Error(`${tableName}.manifests[${manifestIndex}].files must be an array`);
      }
      const files = manifest.files.map((rawFile, fileIndex) => {
        const file = object(rawFile, `${tableName}.${year}.files[${fileIndex}]`);
        const sha256 = string(file.sha256, `${tableName}.${year}.files[${fileIndex}].sha256`);
        if (!/^[a-f0-9]{64}$/.test(sha256)) {
          throw new Error(`${tableName}.${year}.files[${fileIndex}].sha256 is invalid`);
        }
        return {
          publicPath: safePublicPath(file.publicPath, `${tableName}.${year}.files[${fileIndex}].publicPath`),
          size: nonNegativeInteger(file.size, `${tableName}.${year}.files[${fileIndex}].size`),
          sha256,
        };
      });
      return { year, files };
    });
    tables[tableName as SecOwnershipTable] = {
      rows: nonNegativeInteger(table.rows, `snapshot.tables.${tableName}.rows`),
      years,
      manifests,
    };
  }
  const rawTotals = object(root.totals, "snapshot.totals");
  const totals: Record<string, number> = {};
  for (const [key, count] of Object.entries(rawTotals)) {
    totals[key] = nonNegativeInteger(count, `snapshot.totals.${key}`);
  }
  return {
    schemaVersion: nonNegativeInteger(root.schemaVersion, "snapshot.schemaVersion"),
    dataset: string(root.dataset, "snapshot.dataset"),
    generatedAt: string(root.generatedAt, "snapshot.generatedAt"),
    totals,
    tables,
  };
}

async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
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

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

async function raceWithTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  onTimeout: () => Error,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Prevent unhandled rejection if timeout settles first and the underlying work rejects later.
  work.catch(() => undefined);
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(onTimeout()), timeoutMs);
  });
  try {
    return await Promise.race([work, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

class IntegrityMismatchError extends Error {
  public override readonly name = "IntegrityMismatchError";
}

function resolveInsideDirectory(rootDirectory: string, relativePath: string): string {
  const target = resolve(rootDirectory, relativePath);
  const rel = relative(rootDirectory, target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`${relativePath} resolves outside ${rootDirectory}`);
  }
  return target;
}

async function writeAll(handle: FileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
    if (bytesWritten <= 0) {
      throw new Error("Short write while streaming dataset file");
    }
    offset += bytesWritten;
  }
}

async function readStreamWithInactivityTimeout(
  reader: DownloadBodyReader,
  controller: AbortController,
  url: string,
  timeoutMs: number,
  maxBytes?: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectStall: ((error: Error) => void) | undefined;

  const stallPromise = new Promise<never>((_resolve, reject) => {
    rejectStall = reject;
  });
  stallPromise.catch(() => undefined);

  const armTimer = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      controller.abort();
      void reader.cancel?.().catch(() => undefined);
      rejectStall?.(new Error(`download stalled for ${timeoutMs}ms: ${url}`));
    }, timeoutMs);
  };

  const drain = async (): Promise<Buffer> => {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, totalBytes);
      if (value && value.byteLength > 0) {
        armTimer();
        totalBytes += value.byteLength;
        if (maxBytes !== undefined && totalBytes > maxBytes) {
          controller.abort();
          void reader.cancel?.().catch(() => undefined);
          throw new IntegrityMismatchError(
            `${url}: stream exceeded declared size (does not match the snapshot's ${maxBytes} bytes)`,
          );
        }
        chunks.push(Buffer.from(value));
      }
    }
  };

  armTimer();
  const draining = drain();
  draining.catch(() => undefined);
  try {
    return await Promise.race([draining, stallPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    reader.releaseLock?.();
  }
}

interface StreamedFileResult {
  temporaryPath: string;
  bytesWritten: number;
  sha256: string;
}

async function streamToTempFileWithInactivityTimeout(
  reader: DownloadBodyReader,
  controller: AbortController,
  url: string,
  timeoutMs: number,
  maxBytes: number,
  temporaryPath: string,
): Promise<StreamedFileResult> {
  const handle = await open(temporaryPath, "w");
  const hash = createHash("sha256");
  let totalBytes = 0;
  let aborted = false;
  let pendingWrite: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectStall: ((error: Error) => void) | undefined;

  const stallPromise = new Promise<never>((_resolve, reject) => {
    rejectStall = reject;
  });
  stallPromise.catch(() => undefined);

  const armTimer = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      aborted = true;
      controller.abort();
      void reader.cancel?.().catch(() => undefined);
      rejectStall?.(new Error(`download stalled for ${timeoutMs}ms: ${url}`));
    }, timeoutMs);
  };

  const drain = async (): Promise<StreamedFileResult> => {
    while (true) {
      const { done, value } = await reader.read();
      if (aborted) return { temporaryPath, bytesWritten: totalBytes, sha256: "" };
      if (done) {
        return {
          temporaryPath,
          bytesWritten: totalBytes,
          sha256: hash.digest("hex"),
        };
      }
      if (value && value.byteLength > 0) {
        armTimer();
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          aborted = true;
          controller.abort();
          void reader.cancel?.().catch(() => undefined);
          throw new IntegrityMismatchError(
            `${url}: stream exceeded declared size (does not match the snapshot's ${maxBytes} bytes)`,
          );
        }
        hash.update(value);
        pendingWrite = writeAll(handle, value);
        await pendingWrite;
      }
    }
  };

  armTimer();
  const draining = drain();
  draining.catch(() => undefined);
  let succeeded = false;
  try {
    const result = await Promise.race([draining, stallPromise]);
    succeeded = true;
    return result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (!succeeded) {
      aborted = true;
      controller.abort();
      try {
        // Fire-and-forget cancel so a stalled underlying stream cannot hang
        // cleanup and defeat the inactivity timeout.
        void reader.cancel?.().catch(() => undefined);
      } catch {
        // Best-effort cancellation on failing/mock streams.
      }
    }
    try {
      reader.releaseLock?.();
    } catch {
      // Stream lock may already be released or unusable after abort/cancel.
    }
    await pendingWrite.catch(() => undefined);
    await handle.close().catch(() => undefined);
    if (!succeeded) {
      await removePartial(temporaryPath);
    }
  }
}

function fallbackBodyTimeoutMs(timeoutMs: number, expectedBytes: number | undefined): number {
  if (!expectedBytes || expectedBytes <= 0) return timeoutMs;
  const sizeBasedMs = Math.ceil((expectedBytes / FALLBACK_MIN_BYTES_PER_SECOND) * 1000);
  return Math.max(timeoutMs, sizeBasedMs);
}

type DownloadAttemptOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; retryable: boolean; retryAfterMs: number | null; error: Error };

async function attemptDownload<T>(
  url: string,
  formatHttpError: (status: number, statusText: string) => string,
  consumeResponse: (
    response: DownloadResponse,
    controller: AbortController,
  ) => Promise<T>,
  fetcher: DatasetFetcher,
  timeoutMs: number,
): Promise<DownloadAttemptOutcome<T>> {
  const controller = new AbortController();
  try {
    // Phase 1: bound connection + response headers by `timeoutMs`.
    const response = await raceWithTimeout(
      fetcher(url, { signal: controller.signal }),
      timeoutMs,
      () => {
        controller.abort();
        return new Error(`request timed out after ${timeoutMs}ms: ${url}`);
      },
    );

    if (!response.ok) {
      const retryAfterMs =
        response.status === 429 || response.status === 503
          ? parseRetryAfterMs(response.headers?.get?.("retry-after") ?? null)
          : null;
      await response.body?.cancel?.().catch(() => undefined);
      return {
        ok: false,
        retryable: isRetryableHttpStatus(response.status),
        retryAfterMs,
        error: new Error(formatHttpError(response.status, response.statusText)),
      };
    }

    const value = await consumeResponse(response, controller);
    return { ok: true, value };
  } catch (error) {
    return {
      ok: false,
      retryable: !(error instanceof IntegrityMismatchError),
      retryAfterMs: null,
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

function computeBackoffDelayMs(baseDelayMs: number, attempt: number): number {
  if (baseDelayMs <= 0) return 0;
  const capped = Math.min(MAX_RETRY_DELAY_MS, baseDelayMs * 2 ** attempt);
  const floor = Math.floor(capped * 0.75);
  const span = Math.max(1, capped - floor);
  return floor + Math.floor(Math.random() * span);
}

/**
 * Combine exponential backoff with an optional server-supplied `Retry-After`
 * delay, capping both consistently at `MAX_RETRY_DELAY_MS` (30s).
 */
function computeRetryDelayMs(baseDelayMs: number, attempt: number, retryAfterMs: number | null): number {
  const backoff = computeBackoffDelayMs(baseDelayMs, attempt);
  return retryAfterMs !== null ? Math.min(MAX_RETRY_DELAY_MS, Math.max(backoff, retryAfterMs)) : backoff;
}

async function downloadWithRetry<T>(
  url: string,
  formatHttpError: (status: number, statusText: string) => string,
  consumeResponse: (
    response: DownloadResponse,
    controller: AbortController,
  ) => Promise<T>,
  options: {
    fetcher: DatasetFetcher;
    timeoutMs: number;
    retries: number;
    retryDelayMs: number;
  },
): Promise<T> {
  if (!Number.isInteger(options.retries) || options.retries < 0) {
    throw new Error(`retries must be a non-negative integer, got ${options.retries}`);
  }
  let last: Error | null = null;
  for (let attempt = 0; attempt <= options.retries; attempt += 1) {
    const outcome = await attemptDownload(
      url,
      formatHttpError,
      consumeResponse,
      options.fetcher,
      options.timeoutMs,
    );
    if (outcome.ok) return outcome.value;
    if (!outcome.retryable) throw outcome.error;
    last = outcome.error;
    if (attempt < options.retries) {
      const delayMs = computeRetryDelayMs(options.retryDelayMs, attempt, outcome.retryAfterMs);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs));
    }
  }
  throw last ?? new Error(`Request failed: ${url}`);
}

async function downloadTextWithRetry(
  url: string,
  formatHttpError: (status: number, statusText: string) => string,
  options: {
    fetcher: DatasetFetcher;
    timeoutMs: number;
    retries: number;
    retryDelayMs: number;
  },
): Promise<string> {
  return downloadWithRetry(
    url,
    formatHttpError,
    async (response, controller) => {
      if (typeof response.body?.getReader === "function") {
        const buffer = await readStreamWithInactivityTimeout(
          response.body.getReader(),
          controller,
          url,
          options.timeoutMs,
        );
        return buffer.toString("utf8");
      }
      return raceWithTimeout(
        response.text(),
        options.timeoutMs,
        () => {
          controller.abort();
          return new Error(`request timed out after ${options.timeoutMs}ms: ${url}`);
        },
      );
    },
    options,
  );
}

async function downloadVerifiedFileToTarget(
  url: string,
  file: DatasetFile,
  target: string,
  options: {
    fetcher: DatasetFetcher;
    timeoutMs: number;
    retries: number;
    retryDelayMs: number;
  },
): Promise<number> {
  const streamed = await downloadWithRetry<StreamedFileResult>(
    url,
    (status, statusText) => `${file.publicPath}: HTTP ${status} ${statusText}`,
    async (response, controller) => {
      // Unique partial temp file beside the target so an interrupted or
      // concurrent download never leaves a truncated file in place.
      const temporaryPath = `${target}.partial-${process.pid}-${randomUUID()}`;
      let result: StreamedFileResult;
      if (typeof response.body?.getReader === "function") {
        // Stream directly to disk while hashing SHA-256 incrementally so
        // 270MB+ Parquet shards never accumulate in V8 heap / Buffer memory.
        result = await streamToTempFileWithInactivityTimeout(
          response.body.getReader(),
          controller,
          url,
          options.timeoutMs,
          file.size,
          temporaryPath,
        );
      } else {
        // Fallback when a custom/mock response exposes only `arrayBuffer()`.
        const bodyTimeout = fallbackBodyTimeoutMs(options.timeoutMs, file.size);
        const buffer = Buffer.from(
          await raceWithTimeout(
            response.arrayBuffer(),
            bodyTimeout,
            () => {
              controller.abort();
              return new Error(`request timed out after ${bodyTimeout}ms: ${url}`);
            },
          ),
        );
        if (buffer.byteLength !== file.size) {
          throw new IntegrityMismatchError(
            `${file.publicPath}: size ${buffer.byteLength} does not match the snapshot's ${file.size}`,
          );
        }
        const sha256 = createHash("sha256").update(buffer).digest("hex");
        if (sha256 !== file.sha256) {
          throw new IntegrityMismatchError(
            `${file.publicPath}: sha256 ${sha256} does not match the snapshot's ${file.sha256}`,
          );
        }
        try {
          await writeFile(temporaryPath, buffer);
        } catch (error) {
          await removePartial(temporaryPath);
          throw error;
        }
        result = { temporaryPath, bytesWritten: buffer.byteLength, sha256 };
      }

      if (result.bytesWritten !== file.size) {
        await removePartial(result.temporaryPath);
        throw new IntegrityMismatchError(
          `${file.publicPath}: size ${result.bytesWritten} does not match the snapshot's ${file.size}`,
        );
      }
      if (result.sha256 !== file.sha256) {
        await removePartial(result.temporaryPath);
        throw new IntegrityMismatchError(
          `${file.publicPath}: sha256 ${result.sha256} does not match the snapshot's ${file.sha256}`,
        );
      }
      return result;
    },
    options,
  );

  try {
    await rename(streamed.temporaryPath, target);
  } catch (error) {
    await removePartial(streamed.temporaryPath);
    throw error;
  }
  return streamed.bytesWritten;
}

/**
 * Fetch the snapshot, then every file it lists (optionally one table or one
 * year). Returns what was downloaded, what was reused, and the snapshot — the
 * caller needs it to build SQLite without re-reading the network.
 */
export async function downloadSecOwnershipDataset(
  options: DownloadSecOwnershipDatasetOptions
): Promise<DatasetDownloadResult> {
  const {
    destination,
    table,
    year,
    revision = DEFAULT_REVISION,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    retries = DEFAULT_RETRIES,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    fetcher = (url: string, init?: { signal?: AbortSignal }) =>
      fetch(url, init?.signal ? { signal: init.signal } : undefined) as unknown as Promise<DownloadResponse>,
    onSnapshot,
    onPlan,
    onProgress,
  } = options;
  if (!Number.isInteger(retries) || retries < 0) {
    throw new Error(`retries must be a non-negative integer, got ${retries}`);
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`timeoutMs must be a positive finite number, got ${timeoutMs}`);
  }
  if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
    throw new Error(`retryDelayMs must be a non-negative finite number, got ${retryDelayMs}`);
  }
  const dataset = PUBLIC_SEC_OWNERSHIP_DATASET;
  const root = resolve(destination);
  const requestOptions = { fetcher, timeoutMs, retries, retryDelayMs };

  const snapshotText = await downloadTextWithRetry(
    datasetUrl(dataset, revision, "snapshot.json"),
    (status, statusText) =>
      `snapshot.json: HTTP ${status} ${statusText}. ` +
      `The dataset may not be published yet — build your own lake with sec-backfill instead.`,
    requestOptions,
  );
  const snapshot = parseSecOwnershipDatasetSnapshot(JSON.parse(snapshotText));
  if (snapshot.dataset !== PUBLIC_SEC_OWNERSHIP_DATASET) {
    throw new Error(
      `snapshot.json declares dataset "${snapshot.dataset}", expected "${PUBLIC_SEC_OWNERSHIP_DATASET}"`,
    );
  }
  await onSnapshot?.(snapshot);

  const wanted: DatasetFile[] = selectDatasetFiles(snapshot, { table, year }).map(
    (entry) => entry.file,
  );
  if (wanted.length === 0) {
    throw new Error(
      `the snapshot has no files for ${table ?? "any table"}${year === undefined ? "" : ` in ${year}`}`
    );
  }

  const requiredBytes = wanted.reduce((sum, file) => sum + file.size, 0);
  await mkdir(root, { recursive: true });
  const free = await availableBytes(root);
  const plan: DatasetDownloadPlan = {
    destination: root,
    files: wanted.length,
    requiredBytes,
    availableBytes: free,
    enoughSpace: free >= requiredBytes,
  };
  onPlan?.(plan);
  if (!plan.enoughSpace) {
    throw new Error(
      `${(requiredBytes / 1e9).toFixed(1)} GB needed, ${(free / 1e9).toFixed(1)} GB free at ${root}. ` +
        `Pass --table or --year to fetch part of it.`
    );
  }

  let downloadedFiles = 0;
  let reusedFiles = 0;
  let bytes = 0;
  for (const file of wanted) {
    const target = resolveInsideDirectory(root, file.publicPath);
    await mkdir(dirname(target), { recursive: true });

    try {
      const existing = await stat(target);
      if (existing.size === file.size && (await sha256OfFile(target)) === file.sha256) {
        reusedFiles += 1;
        bytes += file.size;
        onProgress?.(`reused ${file.publicPath}`);
        continue;
      }
    } catch {
      // Absent or unreadable: download it below.
    }

    const bytesWritten = await downloadVerifiedFileToTarget(
      datasetUrl(dataset, revision, file.publicPath),
      file,
      target,
      requestOptions,
    );
    downloadedFiles += 1;
    bytes += bytesWritten;
    onProgress?.(`downloaded ${file.publicPath} (${(bytesWritten / 1e6).toFixed(1)} MB)`);
  }

  const snapshotTarget = resolve(root, "snapshot.json");
  const snapshotTemporary = `${snapshotTarget}.partial-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(snapshotTemporary, JSON.stringify(snapshot, null, 2));
    await rename(snapshotTemporary, snapshotTarget);
  } catch (error) {
    await removePartial(snapshotTemporary);
    throw error;
  }
  return {
    dataset,
    destination: root,
    generatedAt: snapshot.generatedAt,
    downloadedFiles,
    reusedFiles,
    bytes,
    snapshot,
  };
}

/** Remove a partial file left by an interrupted run. */
export async function removePartial(path: string): Promise<void> {
  await unlink(path).catch(() => undefined);
}

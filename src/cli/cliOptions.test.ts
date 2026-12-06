import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import JSZip from "jszip";

import { FileDataStore } from "../backfill/adapters/filesystem";
import { createReceiptStore } from "../backfill/receipts";
import { parseDownloadArgs, runCli } from "../cli";
import { parseOptions as parseBackfillOptions, selectPendingWork } from "./secBackfill";
import {
  integrityViolations,
  parseIntegrityOptions,
  runIntegrityAudit,
  runIntegrityCli,
  type IntegrityReport,
} from "./secIntegrity";
import { parseLagsOptions } from "./secLags";

describe("CLI options and public defaults", () => {
  it("sec-backfill requires explicit User-Agent and Tigris bucket (no hardcoded defaults)", () => {
    expect(() =>
      parseBackfillOptions(["--dataset", "form345", "--from", "2024q1", "--to", "2024q1"], {}),
    ).toThrow(/SEC_USER_AGENT/);

    expect(() =>
      parseBackfillOptions(
        ["--dataset", "form345", "--user-agent", "ExampleApp (me@example.com)"],
        {},
      ),
    ).toThrow(/TIGRIS_BUCKET/);

    // Accepts env vars when flags are omitted.
    const fromEnv = parseBackfillOptions(["--dataset", "form345"], {
      SEC_USER_AGENT: "ExampleApp (me@example.com)",
      TIGRIS_BUCKET: "my-bucket",
      TIGRIS_ENDPOINT: "https://s3.example.test",
      TIGRIS_PREFIX: "custom-prefix",
    });
    expect(fromEnv.userAgent).toBe("ExampleApp (me@example.com)");
    expect(fromEnv.tigrisBucket).toBe("my-bucket");
    expect(fromEnv.tigrisEndpoint).toBe("https://s3.example.test");
    expect(fromEnv.tigrisPrefix).toBe("custom-prefix");

    // --store fs does not require a Tigris bucket.
    const fsMode = parseBackfillOptions(
      ["--dataset", "form345", "--store", "fs", "--user-agent", "ExampleApp (me@example.com)"],
      {},
    );
    expect(fsMode.store).toBe("fs");
    expect(fsMode.tigrisBucket).toBe("");
  });

  it("sec-backfill validates --batch-size and --max-passes as positive integers", () => {
    const base = ["--dataset", "form345", "--store", "fs", "--user-agent", "ExampleApp (me@example.com)"];

    for (const bad of ["0", "-1", "1.5", "abc", "Infinity", ""]) {
      expect(() => parseBackfillOptions([...base, "--batch-size", bad], {})).toThrow(/--batch-size/);
      expect(() => parseBackfillOptions([...base, "--max-passes", bad], {})).toThrow(/--max-passes/);
    }

    const valid = parseBackfillOptions([...base, "--batch-size", "4", "--max-passes", "10"], {});
    expect(valid.batchSize).toBe(4);
    expect(valid.maxPasses).toBe(10);
  });

  it("sec-backfill applies --max-items after shard and receipt filtering so dry-run and --run agree", () => {
    const items = [
      { identity: "form345:2020q1" },
      { identity: "form345:2020q2" },
      { identity: "form345:2020q3" },
      { identity: "form345:2020q4" },
    ];
    // First two items are already receipted; --max-items 2 must pick the next two pending items.
    const finished = new Set(["form345:2020q1", "form345:2020q2"]);
    const selected = selectPendingWork(items, { index: 0, count: 1 }, finished, 2);
    expect(selected.map((item) => item.identity)).toEqual(["form345:2020q3", "form345:2020q4"]);
  });

  it("sec-integrity and sec-lags require explicit bucket for --store tigris", () => {
    expect(() =>
      parseIntegrityOptions(["--dataset", "form345", "--round", "r1"], {}),
    ).toThrow(/TIGRIS_BUCKET/);
    expect(
      parseIntegrityOptions(["--dataset", "form345", "--round", "r1", "--store", "fs"], {}).store,
    ).toBe("fs");
    expect(
      parseIntegrityOptions(["--dataset", "form345", "--round", "r1"], {
        TIGRIS_BUCKET: "audit-bucket",
      }).tigrisBucket,
    ).toBe("audit-bucket");

    expect(() => parseLagsOptions([], {})).toThrow(/TIGRIS_BUCKET/);
    expect(parseLagsOptions(["--store", "fs"], {}).store).toBe("fs");
    expect(parseLagsOptions([], { TIGRIS_BUCKET: "lags-bucket" }).tigrisBucket).toBe("lags-bucket");
  });

  it("package.json describes implemented forms accurately and requires Node >=22.12.0", () => {
    const pkg = JSON.parse(
      readFileSync(resolve(__dirname, "../../package.json"), "utf8"),
    ) as { description: string; engines: { node: string } };
    expect(pkg.description).not.toMatch(/13D|13G/);
    expect(pkg.description).toContain("Form 3/4/5");
    expect(pkg.description).toContain("13F");
    expect(pkg.engines.node).toBe(">=22.12.0");
  });

  it("sec-integrity validates --max-windows, all value flags, and unknown options strictly", () => {
    const base = ["--dataset", "form345", "--round", "r1", "--store", "fs"];

    // Missing value at end of argv or immediately followed by another flag.
    expect(() => parseIntegrityOptions([...base, "--max-windows"], {})).toThrow(/--max-windows/);
    expect(() => parseIntegrityOptions([...base, "--max-windows", "--run"], {})).toThrow(/--max-windows/);
    expect(() => parseIntegrityOptions([...base, "--max-windows="], {})).toThrow(/--max-windows/);

    for (const bad of ["0", "-1", "-5", "1.5", "NaN", "Infinity", "abc", "1e2", " ", ""]) {
      expect(() => parseIntegrityOptions([...base, "--max-windows", bad], {})).toThrow(/--max-windows/);
      expect(() => parseIntegrityOptions([...base, `--max-windows=${bad}`], {})).toThrow(/--max-windows/);
    }

    // Missing or empty values on every value flag must fail loudly.
    for (const flagName of [
      "--dataset",
      "--store",
      "--round",
      "--fs-root",
      "--tigris-bucket",
      "--tigris-endpoint",
      "--tigris-prefix",
    ]) {
      expect(() => parseIntegrityOptions([...base, flagName], {})).toThrow(/requires a non-empty value/);
      expect(() => parseIntegrityOptions([...base, `${flagName}=`], {})).toThrow(/requires a non-empty value/);
      expect(() => parseIntegrityOptions([...base, flagName, "--run"], {})).toThrow(/requires a non-empty value/);
    }

    // Unknown options, invalid --run=..., and stray positional arguments must fail loudly.
    expect(() => parseIntegrityOptions([...base, "--unknown"], {})).toThrow(/unknown option/);
    expect(() => parseIntegrityOptions([...base, "--foo=bar"], {})).toThrow(/unknown option/);
    expect(() => parseIntegrityOptions([...base, "-x"], {})).toThrow(/unknown option/);
    expect(() => parseIntegrityOptions([...base, "--run=true"], {})).toThrow(/--run does not take a value/);
    expect(() => parseIntegrityOptions([...base, "extra"], {})).toThrow(/unexpected argument/);

    expect(parseIntegrityOptions([...base, "--max-windows", "3"], {}).maxWindows).toBe(3);
    expect(parseIntegrityOptions(["--dataset=form345", "--round=r1", "--store=fs", "--max-windows=7"], {}).maxWindows).toBe(7);
    expect(parseIntegrityOptions(base, {}).maxWindows).toBeNull();
  });

  it("sec-integrity flags structural integrity violations and sets process.exitCode = 1", async () => {
    const cleanInsiderReport: IntegrityReport = {
      dataset: "form345",
      roundId: "r1",
      windows: 2,
      totalFilings: 10,
      totalRows: 20,
      distinctAccessions: null,
      multiWindowAccessions: 0,
      boundaryOverlaps: [],
      unreceiptedRaw: [],
      insider: {
        duplicateFilingKeys: [],
        orphanTransactions: 0,
        transactionCodes: { P: 10, S: 10 },
        // Real-world SEC quirks preserved verbatim do NOT fail the gate.
        futureDatedTransactions: 2,
        nullTickerTransactions: 1,
        nullSharesTransactions: 1,
        negativeAmounts: 0,
        amendmentsWithoutOriginalDate: 1,
      },
      holdings: null,
    };
    expect(integrityViolations(cleanInsiderReport)).toEqual([]);

    expect(
      integrityViolations({
        ...cleanInsiderReport,
        boundaryOverlaps: ["2024q1[2024-04-01] x 2024q2[2024-04-01]"],
        unreceiptedRaw: ["form345:2024q2"],
        insider: {
          ...cleanInsiderReport.insider!,
          duplicateFilingKeys: ["0001 x2"],
          orphanTransactions: 3,
          negativeAmounts: 1,
        },
      }),
    ).toHaveLength(5);

    const cleanHoldingsReport: IntegrityReport = {
      dataset: "form13f",
      roundId: "r2",
      windows: 2,
      totalFilings: 5,
      totalRows: 100,
      distinctAccessions: 4,
      multiWindowAccessions: 1,
      boundaryOverlaps: [],
      unreceiptedRaw: [],
      insider: null,
      holdings: {
        duplicateHoldingKeys: [],
        orphanHoldings: 0,
        submissionTypes: { "13F-HR": 4, "13F-NT": 1 },
        noticeFilingsWithHoldings: 1,
        nullManagerFilings: 1,
        nullIssuerHoldings: 2,
        zeroPositionHoldings: 3,
        placeholderCusips: 1,
        figiCoverage: 0,
        putCall: { NULL: 100 },
      },
    };
    expect(integrityViolations(cleanHoldingsReport)).toEqual([]);
    expect(
      integrityViolations({
        ...cleanHoldingsReport,
        holdings: {
          ...cleanHoldingsReport.holdings!,
          duplicateHoldingKeys: ["0001/1"],
          orphanHoldings: 2,
        },
      }),
    ).toHaveLength(2);

    // End-to-end audit over a real FileDataStore verifying process.exitCode behavior.
    const makeForm345Zip = async (filingDate: string, duplicateOwner: boolean): Promise<Buffer> => {
      const archive = new JSZip();
      archive.file(
        "SUBMISSION.tsv",
        [
          "ACCESSION_NUMBER\tFILING_DATE\tDOCUMENT_TYPE\tISSUERCIK\tISSUERNAME\tISSUERTRADINGSYMBOL\tPERIOD_OF_REPORT\tDATE_OF_ORIG_SUB\tAFF10B5ONE",
          `0001-24-000001\t${filingDate}\t4\t0000320193\tApple Inc.\tAAPL\t${filingDate}\t\t0`,
        ].join("\n") + "\n",
      );
      const ownerRows = [
        "0001-24-000001\t0001214156\tOwner One\tOfficer\tCEO\t",
        ...(duplicateOwner ? ["0001-24-000001\t0001214156\tOwner One\tOfficer\tCEO\t"] : []),
      ];
      archive.file(
        "REPORTINGOWNER.tsv",
        ["ACCESSION_NUMBER\tRPTOWNERCIK\tRPTOWNERNAME\tRPTOWNER_RELATIONSHIP\tRPTOWNER_TITLE\tRPTOWNER_TXT", ...ownerRows].join("\n") + "\n",
      );
      archive.file(
        "NONDERIV_TRANS.tsv",
        [
          "ACCESSION_NUMBER\tNONDERIV_TRANS_SK\tSECURITY_TITLE\tTRANS_DATE\tDEEMED_EXECUTION_DATE\tTRANS_FORM_TYPE\tTRANS_CODE\tEQUITY_SWAP_INVOLVED\tTRANS_SHARES\tTRANS_PRICEPERSHARE\tTRANS_ACQUIRED_DISP_CD\tSHRS_OWND_FOLWNG_TRANS\tDIRECT_INDIRECT_OWNERSHIP\tNATURE_OF_OWNERSHIP",
          `0001-24-000001\t1\tCommon Stock\t${filingDate}\t\t4\tP\t0\t100\t150\tA\t1000\tD\t`,
        ].join("\n") + "\n",
      );
      archive.file(
        "DERIV_TRANS.tsv",
        "ACCESSION_NUMBER\tDERIV_TRANS_SK\tSECURITY_TITLE\tCONV_EXERCISE_PRICE\tTRANS_DATE\tDEEMED_EXECUTION_DATE\tTRANS_FORM_TYPE\tTRANS_CODE\tEQUITY_SWAP_INVOLVED\tTRANS_SHARES\tTRANS_TOTAL_VALUE\tTRANS_PRICEPERSHARE\tTRANS_ACQUIRED_DISP_CD\tEXCERCISE_DATE\tEXPIRATION_DATE\tUNDLYNG_SEC_TITLE\tUNDLYNG_SEC_SHARES\tSHRS_OWND_FOLWNG_TRANS\tDIRECT_INDIRECT_OWNERSHIP\tNATURE_OF_OWNERSHIP\n",
      );
      return archive.generateAsync({ type: "nodebuffer" });
    };

    const previousExitCode = process.exitCode;
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      // 1. Clean receipted window leaves exitCode untouched.
      const cleanRoot = await mkdtemp(join(tmpdir(), "sec-integrity-clean-"));
      const cleanStore = new FileDataStore(cleanRoot);
      await cleanStore.put("raw/sec345/datasets/2024q1/abc.zip", await makeForm345Zip("15-MAR-2024", false));
      const cleanReceipts = createReceiptStore({ store: cleanStore, root: "rounds", roundId: "r-clean" });
      await cleanReceipts.write("form345:2024q1", Buffer.from("{}"));

      process.exitCode = 0;
      const cleanResult = await runIntegrityCli(
        ["--dataset", "form345", "--round", "r-clean", "--store", "fs", "--fs-root", cleanRoot],
        {},
      );
      expect(cleanResult.violations).toEqual([]);
      expect(process.exitCode).toBe(0);

      // 2. Duplicate filing key + unreceipted raw window:
      // Programmatic runIntegrityAudit() returns violations WITHOUT mutating process.exitCode.
      const badRoot = await mkdtemp(join(tmpdir(), "sec-integrity-bad-"));
      const badStore = new FileDataStore(badRoot);
      await badStore.put("raw/sec345/datasets/2024q1/dup.zip", await makeForm345Zip("15-MAR-2024", true));

      process.exitCode = 0;
      const programmaticBad = await runIntegrityAudit(
        parseIntegrityOptions(["--dataset", "form345", "--round", "r-bad", "--store", "fs", "--fs-root", badRoot], {}),
      );
      expect(programmaticBad.violations.length).toBeGreaterThanOrEqual(2);
      expect(process.exitCode).toBe(0);

      // CLI entrypoint runIntegrityCli() sets process.exitCode = 1 on integrity violations.
      const cliBad = await runIntegrityCli(
        ["--dataset", "form345", "--round", "r-bad", "--store", "fs", "--fs-root", badRoot],
        {},
      );
      expect(cliBad.violations.length).toBeGreaterThanOrEqual(2);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = previousExitCode;
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("root CLI parses --flag value and --flag=value and rejects invalid/missing/unknown flags", async () => {
    // Valid space-separated flags.
    expect(
      parseDownloadArgs([
        "--out",
        "/tmp/sec-out",
        "--table",
        "insider_transactions",
        "--year",
        "2024",
        "--revision",
        "v1",
        "--sqlite",
        "/tmp/sec-out/custom.db",
      ]),
    ).toEqual({
      help: false,
      destination: resolve("/tmp/sec-out"),
      table: "insider_transactions",
      year: 2024,
      revision: "v1",
      sqlite: true,
      sqlitePath: resolve("/tmp/sec-out/custom.db"),
    });

    // Valid --flag=value syntax and bare --sqlite followed by another flag.
    expect(
      parseDownloadArgs([
        "--out=/tmp/sec-eq",
        "--table=institutional_holdings",
        "--year=2025",
        "--revision=main",
        "--sqlite=/tmp/sec-eq/h.db",
      ]),
    ).toEqual({
      help: false,
      destination: resolve("/tmp/sec-eq"),
      table: "institutional_holdings",
      year: 2025,
      revision: "main",
      sqlite: true,
      sqlitePath: resolve("/tmp/sec-eq/h.db"),
    });

    expect(parseDownloadArgs(["--sqlite", "--year=2024"])).toMatchObject({
      sqlite: true,
      sqlitePath: undefined,
      year: 2024,
    });

    expect(parseDownloadArgs(["--help"]).help).toBe(true);
    expect(parseDownloadArgs(["-h"]).help).toBe(true);
    expect(parseDownloadArgs(["--out", "-h"]).help).toBe(true);
    expect(parseDownloadArgs(["--revision", "-h"]).help).toBe(true);
    expect(parseDownloadArgs(["--out", "--help"]).help).toBe(true);

    // Reject empty / missing flag values.
    for (const badArgs of [
      ["--table"],
      ["--table="],
      ["--table", ""],
      ["--table", "--year", "2024"],
      ["--year"],
      ["--year="],
      ["--year", ""],
      ["--year", "--sqlite"],
      ["--out"],
      ["--out="],
      ["--revision"],
      ["--revision="],
      ["--sqlite="],
      ["--sqlite", ""],
    ]) {
      expect(() => parseDownloadArgs(badArgs)).toThrow(/requires a non-empty/);
    }

    // Reject non-4-digit / out-of-range --year values.
    for (const badYear of ["-5", "0", "0000", "999", "1899", "10000", "2024.5", "abc", "+2024", " 2024 "]) {
      expect(() => parseDownloadArgs(["--year", badYear])).toThrow(/--year must be a four-digit year/);
      expect(() => parseDownloadArgs([`--year=${badYear}`])).toThrow(/--year must be a four-digit year/);
    }

    // Reject invalid --table value.
    expect(() => parseDownloadArgs(["--table=bogus"])).toThrow(/--table must be one of/);

    // Reject unrecognized flags and stray positional args instead of silently downloading everything.
    for (const unknownArgs of [
      ["--tabel", "insider_transactions"],
      ["--unknown"],
      ["--foo=bar"],
      ["-x"],
      ["stray-arg"],
      ["--year=2024", "extra"],
    ]) {
      expect(() => parseDownloadArgs(unknownArgs)).toThrow(/unknown option|unexpected argument/);
    }

    // runCli rejects bad download flags and sets exitCode = 1 on unknown commands without touching the network.
    const previousExitCode = process.exitCode;
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(runCli(["download", "--unknown"])).rejects.toThrow(/unknown option/);
      await expect(runCli(["download", "--year=-5"])).rejects.toThrow(/--year must be a four-digit year/);

      process.exitCode = 0;
      await runCli(["not-a-command"]);
      expect(process.exitCode).toBe(1);

      process.exitCode = 0;
      await runCli(["download", "--help"]);
      expect(process.exitCode).toBe(0);
    } finally {
      process.exitCode = previousExitCode;
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});

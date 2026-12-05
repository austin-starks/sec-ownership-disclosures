import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { parseOptions as parseBackfillOptions, selectPendingWork } from "./secBackfill";
import { parseIntegrityOptions } from "./secIntegrity";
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
});

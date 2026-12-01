import type { ThirteenFDatasetRows, ThirteenFFilingRow } from "./infoTable";

import {
  THIRTEEN_F_DOLLARS_FROM,
  normalizeThirteenFValuesToDollars,
  reportsValueInThousands,
} from "./thirteenFValueUnits";

function filing(accession: string, filingDate: string): ThirteenFFilingRow {
  return {
    accession,
    filingDate,
    availableAt: new Date(`${filingDate}T23:59:59.999Z`),
    availabilitySource: "test",
    submissionType: "13F-HR",
    cik: "0000000001",
    managerName: "Test Manager",
    periodOfReport: null,
    reportCalendarOrQuarter: null,
    isAmendment: null,
    amendmentNo: null,
    amendmentType: null,
    dateReported: null,
    rawArchiveKey: "test",
  };
}

function holding(accession: string, value: number | null) {
  return {
    accession,
    infoTableSk: `${accession}-1`,
    availableAt: new Date("2023-01-01T00:00:00.000Z"),
    availabilitySource: "test",
    issuerName: "Test Issuer",
    titleOfClass: "COM",
    cusip: "037833100",
    figi: null,
    value,
    sharesAmount: 100,
    sharesType: "SH",
    putCall: null,
    discretion: null,
    otherManager: null,
    votingSole: null,
    votingShared: null,
    votingNone: null,
    rawArchiveKey: "test",
  };
}

function dataset(
  filings: ReturnType<typeof filing>[],
  holdings: ReturnType<typeof holding>[],
): ThirteenFDatasetRows {
  return { filings, holdings } as unknown as ThirteenFDatasetRows;
}

describe("reportsValueInThousands", () => {
  it("splits on the filing date SEC's amendments took effect", () => {
    expect(THIRTEEN_F_DOLLARS_FROM).toBe("2023-01-01");
    expect(reportsValueInThousands("2022-12-31")).toBe(true);
    expect(reportsValueInThousands("2023-01-01")).toBe(false);
    expect(reportsValueInThousands("2023-02-14")).toBe(false);
  });

  it("is false for a missing date rather than defaulting to scaling", () => {
    // Defaulting to "thousands" would multiply an unknown row by 1000.
    expect(reportsValueInThousands(null)).toBe(false);
    expect(reportsValueInThousands(undefined)).toBe(false);
    expect(reportsValueInThousands("")).toBe(false);
  });
});

describe("normalizeThirteenFValuesToDollars", () => {
  it("scales a pre-2023 filing to dollars and leaves a 2023 filing alone", () => {
    const rows = dataset(
      [filing("A", "2022-11-14"), filing("B", "2023-02-14")],
      [holding("A", 1_234), holding("B", 1_234_000)],
    );

    const report = normalizeThirteenFValuesToDollars(rows);

    expect(rows.holdings[0]!.value).toBe(1_234_000);
    expect(rows.holdings[1]!.value).toBe(1_234_000);
    expect(report).toMatchObject({ scaled: 1, untouched: 1, unresolvedFilingDate: 0 });
  });

  it("keys on the FILING date, so Q4-2022 holdings filed in 2023 stay in dollars", () => {
    // The trap: periodOfReport is 2022-12-31 but the filing landed in February
    // 2023 under the new rule. Keying on the period would inflate it 1000x.
    const rows = dataset([filing("A", "2023-02-10")], [holding("A", 5_000_000)]);

    normalizeThirteenFValuesToDollars(rows);

    expect(rows.holdings[0]!.value).toBe(5_000_000);
  });

  it("leaves a holding whose filing is absent unscaled, and counts it", () => {
    const rows = dataset([], [holding("ORPHAN", 42)]);

    const report = normalizeThirteenFValuesToDollars(rows);

    expect(rows.holdings[0]!.value).toBe(42);
    expect(report.unresolvedFilingDate).toBe(1);
    expect(report.scaled).toBe(0);
  });

  it("ignores a null value instead of turning it into zero", () => {
    const rows = dataset([filing("A", "2020-05-15")], [holding("A", null)]);

    const report = normalizeThirteenFValuesToDollars(rows);

    expect(rows.holdings[0]!.value).toBeNull();
    expect(report.scaled).toBe(0);
    expect(report.untouched).toBe(0);
  });

  it("retries unresolved holdings after their filing arrives and scales them once", () => {
    const missing = dataset([], [holding("LATE", 7)]);
    expect(normalizeThirteenFValuesToDollars(missing).unresolvedFilingDate).toBe(1);
    expect(normalizeThirteenFValuesToDollars(missing).unresolvedFilingDate).toBe(1);
    const enriched = { ...missing, filings: dataset([filing("LATE", "2019-08-14")], []).filings };
    expect(normalizeThirteenFValuesToDollars(enriched).scaled).toBe(1);
    expect(normalizeThirteenFValuesToDollars(enriched).scaled).toBe(0);
    expect(enriched.holdings[0]).toMatchObject({ value: 7_000, valueUnitSource: "date" });
  });

  it("is idempotent: a second pass skips rows that already carry valueUnitSource", () => {
    const rows = dataset([filing("A", "2019-08-14")], [holding("A", 7)]);

    const first = normalizeThirteenFValuesToDollars(rows);
    expect(rows.holdings[0]!.value).toBe(7_000);
    expect(rows.holdings[0]!.valueUnitSource).toBe("date");
    expect(first).toMatchObject({ scaled: 1, untouched: 0 });

    const second = normalizeThirteenFValuesToDollars(rows);
    expect(rows.holdings[0]!.value).toBe(7_000);
    expect(rows.holdings[0]!.valueUnitSource).toBe("date");
    expect(second).toMatchObject({ scaled: 0, untouched: 1, overrodeDate: 0, decidedByDateAlone: 0 });
  });
});

describe("the filing decides its own unit, with the date as a prior", () => {
  function shares(accession: string, value: number, sharesAmount: number) {
    return { ...holding(accession, value), sharesAmount, sharesType: "SH", putCall: null };
  }

  it("overrides a pre-2023 date when the filing is plainly already in dollars", () => {
    // The 2013-12-09 case: a filer reporting whole dollars a decade early.
    // Scaling would have implied $170,400,000 a share for Berkshire A.
    const rows = dataset(
      [filing("UBS", "2013-12-09")],
      [
        shares("UBS", 170_000_000, 1_000),
        shares("UBS", 50_000_000, 1_000_000),
        shares("UBS", 20_000_000, 400_000),
        shares("UBS", 9_000_000, 300_000),
        shares("UBS", 4_000_000, 100_000),
      ],
    );

    const report = normalizeThirteenFValuesToDollars(rows);

    expect(rows.holdings[0]!.value).toBe(170_000_000);
    expect(report.scaled).toBe(0);
    expect(report.overrodeDate).toBe(1);
  });

  it("overrides a post-2023 date when the filing is plainly still in thousands", () => {
    // The mirror case, 9,802 filings of it, which nothing was looking for.
    const rows = dataset(
      [filing("LATE", "2024-05-15")],
      [
        shares("LATE", 50, 1_000),
        shares("LATE", 120, 2_000),
        shares("LATE", 33, 700),
        shares("LATE", 88, 1_500),
        shares("LATE", 41, 900),
      ],
    );

    const report = normalizeThirteenFValuesToDollars(rows);

    expect(rows.holdings[0]!.value).toBe(50_000);
    expect(report.scaled).toBe(5);
    expect(report.overrodeDate).toBe(1);
  });

  it("leaves an ordinary filing alone rather than second-guessing it", () => {
    // Median implied ~$50 a share as filed under the thousands convention is
    // 0.05, comfortably inside the band, so the date stands.
    const rows = dataset(
      [filing("NORMAL", "2019-08-14")],
      [
        shares("NORMAL", 50, 1_000),
        shares("NORMAL", 75, 1_500),
        shares("NORMAL", 30, 600),
        shares("NORMAL", 90, 1_800),
        shares("NORMAL", 45, 900),
      ],
    );

    const report = normalizeThirteenFValuesToDollars(rows);

    expect(report.scaled).toBe(5);
    expect(report.overrodeDate).toBe(0);
  });

  it("falls back to the date when a filing has too few share rows to judge", () => {
    // All-bond or all-option filings carry no share count to reason from.
    const rows = dataset([filing("BONDS", "2019-08-14")], [holding("BONDS", 1_234)]);

    const report = normalizeThirteenFValuesToDollars(rows);

    expect(rows.holdings[0]!.value).toBe(1_234_000);
    expect(report.decidedByDateAlone).toBe(1);
    expect(report.overrodeDate).toBe(0);
  });

  it("does not let one penny stock flip a filing, because the median decides", () => {
    // A single sub-$1 holding in an otherwise ordinary dollars-era filing.
    const rows = dataset(
      [filing("PENNY", "2024-05-15")],
      [
        shares("PENNY", 0.4, 1_000),
        shares("PENNY", 50_000, 1_000),
        shares("PENNY", 75_000, 1_500),
        shares("PENNY", 30_000, 600),
        shares("PENNY", 90_000, 1_800),
      ],
    );

    const report = normalizeThirteenFValuesToDollars(rows);

    expect(report.scaled).toBe(0);
    expect(report.overrodeDate).toBe(0);
  });

  it("does not multiply a 2023+ whole-dollar penny-priced book by 1000", () => {
    // Sub-$0.50 microcap book reported cleanly in whole dollars: previously
    // triggered the < $0.50 override and inflated every holding 1000x.
    const rows = dataset(
      [filing("PENNYBOOK", "2024-05-15")],
      [
        shares("PENNYBOOK", 18_000, 100_000), // $0.18
        shares("PENNYBOOK", 25_000, 100_000), // $0.25
        shares("PENNYBOOK", 32_000, 100_000), // $0.32
        shares("PENNYBOOK", 40_000, 100_000), // $0.40
        shares("PENNYBOOK", 48_000, 100_000), // $0.48
      ],
    );

    const report = normalizeThirteenFValuesToDollars(rows);

    expect(rows.holdings.map((h) => h.value)).toEqual([18_000, 25_000, 32_000, 40_000, 48_000]);
    expect(report.scaled).toBe(0);
    expect(report.overrodeDate).toBe(0);
  });

  it("does not override a mixed penny-and-normal 2023+ book even when the median is below $0.15", () => {
    // Three sub-dime holdings pull the median to $0.10, but scaling by 1000
    // would turn the $15 and $40 holdings into $15,000 and $40,000/share.
    const rows = dataset(
      [filing("MIXED", "2024-05-15")],
      [
        shares("MIXED", 5_000, 100_000),   // $0.05
        shares("MIXED", 8_000, 100_000),   // $0.08
        shares("MIXED", 10_000, 100_000),  // $0.10
        shares("MIXED", 150_000, 10_000),  // $15.00
        shares("MIXED", 400_000, 10_000),  // $40.00
      ],
    );

    const report = normalizeThirteenFValuesToDollars(rows);

    expect(rows.holdings[0]!.value).toBe(5_000);
    expect(rows.holdings[4]!.value).toBe(400_000);
    expect(report.scaled).toBe(0);
    expect(report.overrodeDate).toBe(0);
  });

  it("ignores warrant and right rows when inferring common-share implied prices", () => {
    const rows = dataset(
      [filing("WARRANTS", "2024-05-15")],
      [
        { ...shares("WARRANTS", 5_000, 100_000), titleOfClass: "WT" },
        { ...shares("WARRANTS", 6_000, 100_000), titleOfClass: "WARRANT" },
        { ...shares("WARRANTS", 7_000, 100_000), titleOfClass: "COM *W EXP 01/01/2028" },
        { ...shares("WARRANTS", 8_000, 100_000), titleOfClass: "RIGHTS" },
        { ...shares("WARRANTS", 9_000, 100_000), titleOfClass: "WTS" },
      ],
    );

    const report = normalizeThirteenFValuesToDollars(rows);

    expect(rows.holdings[0]!.value).toBe(5_000);
    expect(report.scaled).toBe(0);
    expect(report.decidedByDateAlone).toBe(1);
    expect(report.overrodeDate).toBe(0);
  });

  it("uses peer-CUSIP consensus across independent managers to protect a sub-dime penny book", () => {
    const cusips = ["111111101", "222222102", "333333103", "444444104", "555555105"];
    const pennyBook = (accession: string) =>
      cusips.map((cusip, idx) => ({
        ...shares(accession, (idx + 4) * 1_000, 100_000), // $0.04 .. $0.08
        cusip,
      }));
    const rows = dataset(
      [
        { ...filing("PEER1", "2024-05-15"), cik: "0000000001", periodOfReport: "2024-03-31" },
        { ...filing("PEER2", "2024-05-15"), cik: "0000000002", periodOfReport: "2024-03-31" },
        { ...filing("SUBDIME", "2024-05-15"), cik: "0000000003", periodOfReport: "2024-03-31" },
      ],
      [...pennyBook("PEER1"), ...pennyBook("PEER2"), ...pennyBook("SUBDIME")],
    );

    const report = normalizeThirteenFValuesToDollars(rows);

    expect(rows.holdings.every((h) => h.value! <= 8_000)).toBe(true);
    expect(report.scaled).toBe(0);
    expect(report.overrodeDate).toBe(0);
  });

  it("counts independent managers and never lets a manager's later amendment alter an earlier filing", () => {
    const cusips = ["111111101", "222222102", "333333103", "444444104", "555555105"];
    const thousandsBook = (accession: string) =>
      cusips.map((cusip) => ({
        ...shares(accession, 100, 2_000), // $50/share reported in thousands -> $100,000
        cusip,
      }));

    // Baseline: two independent managers whose original reports both normalize to $100,000.
    const originalsOnly = dataset(
      [
        { ...filing("M1-ORIG", "2024-05-15"), cik: "0000000001", periodOfReport: "2024-03-31" },
        { ...filing("M2-ORIG", "2024-05-15"), cik: "0000000002", periodOfReport: "2024-03-31" },
      ],
      [...thousandsBook("M1-ORIG"), ...thousandsBook("M2-ORIG")],
    );
    normalizeThirteenFValuesToDollars(originalsOnly);
    expect(originalsOnly.holdings.every((h) => h.value === 100_000)).toBe(true);

    // Adding manager 1's later amendment must neither grant a second vote for CIK 1
    // nor retroactively alter the earlier May 15 originals.
    const withLaterAmendment = dataset(
      [
        { ...filing("M1-ORIG", "2024-05-15"), cik: "0000000001", periodOfReport: "2024-03-31" },
        { ...filing("M2-ORIG", "2024-05-15"), cik: "0000000002", periodOfReport: "2024-03-31" },
        {
          ...filing("M1-AMEND", "2024-06-15"),
          cik: "0000000001",
          periodOfReport: "2024-03-31",
          submissionType: "13F-HR/A",
          isAmendment: true,
        },
      ],
      [...thousandsBook("M1-ORIG"), ...thousandsBook("M2-ORIG"), ...thousandsBook("M1-AMEND")],
    );
    normalizeThirteenFValuesToDollars(withLaterAmendment);
    const originalHoldings = withLaterAmendment.holdings.filter(
      (h) => h.accession === "M1-ORIG" || h.accession === "M2-ORIG",
    );
    expect(originalHoldings.every((h) => h.value === 100_000)).toBe(true);

    // Even a third independent manager filing later (2024-06-15) must not retroactively
    // influence filings with an earlier availableAt (2024-05-15).
    const withFuturePeer = dataset(
      [
        { ...filing("M1-ORIG", "2024-05-15"), cik: "0000000001", periodOfReport: "2024-03-31" },
        { ...filing("M2-ORIG", "2024-05-15"), cik: "0000000002", periodOfReport: "2024-03-31" },
        { ...filing("M3-LATE", "2024-06-15"), cik: "0000000003", periodOfReport: "2024-03-31" },
      ],
      [...thousandsBook("M1-ORIG"), ...thousandsBook("M2-ORIG"), ...thousandsBook("M3-LATE")],
    );
    normalizeThirteenFValuesToDollars(withFuturePeer);
    const mayHoldings = withFuturePeer.holdings.filter(
      (h) => h.accession === "M1-ORIG" || h.accession === "M2-ORIG",
    );
    expect(mayHoldings.every((h) => h.value === 100_000)).toBe(true);
  });

  it("still catches a genuine post-2023 thousands misreport even with one BRK.A-like outlier", () => {
    const holdings = Array.from({ length: 19 }, (_, idx) =>
      shares("LATE20", 40 + idx * 3, 1_000), // $40-$94/share reported in thousands -> 0.04-0.094
    );
    holdings.push(shares("LATE20", 600, 1)); // BRK.A at $600,000/share in thousands -> 600
    const rows = dataset([filing("LATE20", "2024-05-15")], holdings);

    const report = normalizeThirteenFValuesToDollars(rows);

    expect(rows.holdings[0]!.value).toBe(40_000);
    expect(rows.holdings[19]!.value).toBe(600_000);
    expect(report.scaled).toBe(20);
    expect(report.overrodeDate).toBe(1);
  });

  it("does not pool undated filings from different years under an empty period key", () => {
    const cusips = ["111111101", "222222102", "333333103", "444444104", "555555105"];
    // Two 2015 undated filings report a stock at $500/share (thousands -> 0.50).
    const oldHighPrice = (accession: string) =>
      cusips.map((cusip) => ({ ...shares(accession, 500, 1_000), cusip }));
    // A 2024 undated filing holds the same CUSIPs after a 1000-for-1 split/collapse
    // cleanly in whole dollars at $0.50/share. If pooled under "", the 2015 $500
    // peers would yield medianRatio = 0.001 and erroneously multiply 2024 by 1000.
    const recentDollars = cusips.map((cusip) => ({ ...shares("UNDATED-2024", 50_000, 100_000), cusip }));

    const rows = dataset(
      [
        { ...filing("UNDATED-2015-A", "2015-05-15"), cik: "0000000001" },
        { ...filing("UNDATED-2015-B", "2015-05-15"), cik: "0000000002" },
        { ...filing("UNDATED-2024", "2024-05-15"), cik: "0000000003" },
      ],
      [...oldHighPrice("UNDATED-2015-A"), ...oldHighPrice("UNDATED-2015-B"), ...recentDollars],
    );

    normalizeThirteenFValuesToDollars(rows);

    const recent = rows.holdings.filter((h) => h.accession === "UNDATED-2024");
    expect(recent.every((h) => h.value === 50_000)).toBe(true);
  });

  it("propagates earlier peers' settled scaleByAccession verdict to later batches in the same period", () => {
    const cusips = ["111111101", "222222102", "333333103", "444444104", "555555105"];
    const thousandsBook = (accession: string) =>
      cusips.map((cusip) => ({
        ...shares(accession, 100, 2_000), // $50/share reported in thousands (raw $0.05) -> $100,000
        cusip,
      }));
    const dollarsBook = (accession: string) =>
      cusips.map((cusip) => ({
        ...shares(accession, 100_000, 2_000), // $50/share reported in whole dollars -> $100,000
        cusip,
      }));

    // At t1 (May 15), M1 and M2 both misreport in thousands post-2023 and override
    // the date prior to scale=true ($50/share). At t2 (June 15), M3 (thousands) and
    // M4 (dollars) must compare against M1/M2's settled $50/share, NOT raw $0.05/share.
    const rows = dataset(
      [
        { ...filing("M1-MAY", "2024-05-15"), cik: "0000000001", periodOfReport: "2024-03-31" },
        { ...filing("M2-MAY", "2024-05-15"), cik: "0000000002", periodOfReport: "2024-03-31" },
        { ...filing("M3-JUN-THOUSANDS", "2024-06-15"), cik: "0000000003", periodOfReport: "2024-03-31" },
        { ...filing("M4-JUN-DOLLARS", "2024-06-15"), cik: "0000000004", periodOfReport: "2024-03-31" },
      ],
      [
        ...thousandsBook("M1-MAY"),
        ...thousandsBook("M2-MAY"),
        ...thousandsBook("M3-JUN-THOUSANDS"),
        ...dollarsBook("M4-JUN-DOLLARS"),
      ],
    );

    normalizeThirteenFValuesToDollars(rows);

    expect(rows.holdings.filter((h) => h.accession === "M3-JUN-THOUSANDS").every((h) => h.value === 100_000)).toBe(true);
    expect(rows.holdings.filter((h) => h.accession === "M4-JUN-DOLLARS").every((h) => h.value === 100_000)).toBe(true);
  });
});

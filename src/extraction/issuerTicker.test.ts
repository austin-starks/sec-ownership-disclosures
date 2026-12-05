import { resolveIssuerTicker } from "./issuerTicker";

/** Every input below was filed as `issuerTradingSymbol` and is in the published dataset. */
describe("resolveIssuerTicker", () => {
  it.each([
    ["AAPL", "AAPL"],
    ["BRK.B", "BRK.B"],
    ["GEF-B", "GEF-B"],
    [" msft ", "MSFT"],
    ["vicr", "VICR"],
    ['"""OMEX"""', "OMEX"],
    ["(SIRI)", "SIRI"],
    ["NYSE: KRC", "KRC"],
    ["NYSE:FLG", "FLG"],
    ["NASDAQ:SVC", "SVC"],
    ["ASX:LNW", "LNW"],
    ["BF'B", "BF.B"],
    ["N O G", "NOG"],
    ["SIRI (1)", "SIRI"],
    ["AAPL [1]", "AAPL"],
    ["MTLp (1)", "MTLp"],
  ])("cleans %j to %j", (filed, expected) => {
    expect(resolveIssuerTicker(filed)).toBe(expected);
  });

  it.each([
    ["LEN, LEN.B", "LEN"],
    ["WLY, WLYB", "WLY"],
    ["GEF,GEF.B", "GEF"],
    ["Z AND ZG", "Z"],
    ["BIO BIO.B", "BIO"],
    ["CRDA CRDB", "CRDA"],
    ["MOGA/MOGB", "MOGA"],
    ["GTII/GTBIF", "GTII"],
    ["OPGN,OPGNW", "OPGN"],
  ])("takes the first class from the list %j", (filed, expected) => {
    expect(resolveIssuerTicker(filed)).toBe(expected);
  });

  it.each([
    ["MTLp", "MTLp"],
    ["CELGr", "CELGr"],
    ["WRKw", "WRKw"],
    ["NYSE: MTLp", "MTLp"],
    ["(MTLp)", "MTLp"],
    ["MTLp, MTL", "MTLp"],
    ["MTLp / MTL", "MTLp"],
  ])("keeps the lowercase class letter in %j as %j", (filed, expected) => {
    expect(resolveIssuerTicker(filed)).toBe(expected);
  });

  it("keeps real single-token symbols like SEE while rejecting multi-word prose", () => {
    expect(resolveIssuerTicker("SEE")).toBe("SEE");
    expect(resolveIssuerTicker("SEE NOTE")).toBeNull();
    expect(resolveIssuerTicker("NO DATA")).toBeNull();
  });

  it.each([
    null,
    undefined,
    "",
    "   ",
    "none",
    "None",
    "NONE",
    "n/a",
    "N/A",
    "NA",
    "N.A",
    "N.A.",
    "N O N E",
    "N A",
    "Na, AAPL",
    "NONe, AAPL",
    "NULl, AAPL",
    "SEE FOOTNOTE 1",
    "SEE FOOTNOTE (1)",
    "NO TICKER",
    "NOT LISTED",
    "(1)",
    "1314152",
    "GRAYBAR",
    "NOT TRADED",
  ])(
    "returns null for %j, which names no listed symbol",
    (filed) => {
      expect(resolveIssuerTicker(filed)).toBeNull();
    }
  );
});

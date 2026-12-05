/**
 * The one symbol a price table can join on, read from `issuerTradingSymbol`.
 *
 * That field is free text typed by the filer, and SEC does not validate it.
 * Measured on the published dataset: 0.8% of 2026 insider transactions and 1.6%
 * of 2015's are not ticker-shaped — `vicr`, `NYSE: KRC`, `(SIRI)`, `"OMEX"`,
 * `LEN, LEN.B`, `Z AND ZG`, `N O G`, `none`, `n/a`, a bare CIK. A join on the raw
 * value silently drops every one of those trades.
 *
 * Only the row's own text is read, so the result is as point-in-time as the
 * filing. When a filer lists several share classes the FIRST is taken; the
 * filed text stays in `issuerTicker` for anyone who needs the list. A value with
 * no symbol in it — usually a private issuer — resolves to null rather than to
 * a guess.
 */

const SYMBOL = /^[A-Z]{1,5}(?:[.\-/][A-Z0-9]{1,2})?$/;
/**
 * `MTLp`, `CELGr`, `WRKw`: a lowercase trailing letter is the share class, the
 * same convention `resolveHoldingTickers` keeps. Uppercasing would price the
 * preferred or the when-issued line as the common stock.
 */
const CLASS_SUFFIX = /^[A-Z]{1,5}[a-z]$/;

/** Whole values or tokens that mean "this issuer has no ticker". */
const PLACEHOLDERS = new Set([
  "NONE",
  "N/A",
  "NA",
  "N.A",
  "N.A.",
  "NULL",
  "NIL",
  "NOT APPLICABLE",
  "NOT TRADED",
  "NOT LISTED",
  "NO TICKER",
  "NO SYMBOL",
  "NONE LISTED",
  "UNLISTED",
  "PRIVATE",
  "-",
  "--",
]);

/** Leading words that indicate multi-word prose ("SEE FOOTNOTE 1", "NO DATA", "NOT YET") rather than a symbol list. */
const MULTI_WORD_PROSE_PREFIXES = new Set(["SEE", "NO", "NOT", "NON"]);

/** `NYSE: KRC`, `ASX:LNW`, `NASDAQ:SVC`, `NYSE: MTLp` — the venue is not part of the symbol. */
function withoutVenue(value: string): string {
  const colon = value.lastIndexOf(":");
  return colon >= 0 ? value.slice(colon + 1) : value;
}

/** `GTII/GTBIF` lists two symbols; `BRK/B` is one symbol with its class. */
function splitSlashList(token: string): string[] {
  const parts = token.split("/");
  const [, classPart] = parts;
  if (parts.length === 2 && classPart !== undefined && classPart.length <= 2) return [token];
  return parts;
}

function normalizeSymbolToken(raw: string): string | null {
  const upper = raw.toUpperCase();
  if (PLACEHOLDERS.has(upper)) return null;
  if (CLASS_SUFFIX.test(raw)) return raw;
  return SYMBOL.test(upper) ? upper : null;
}

export function resolveIssuerTicker(filed: string | null | undefined): string | null {
  if (!filed) return null;
  const trimmed = filed.trim();
  if (!trimmed) return null;

  // Preserve original casing while stripping venue prefixes, numeric footnote markers
  // (`SIRI (1)`, `AAPL [1]`), and wrapper punctuation so lowercase share-class suffixes
  // (`NYSE: MTLp`, `MTLp, MTL`) survive before CLASS_SUFFIX checks.
  const stripped = withoutVenue(
    trimmed
      .replace(/\(\d+\)|\[\d+\]/g, " ")
      .replace(/["()[\]*]/g, " ")
      // `BF'B` uses an apostrophe as the class separator.
      .replace(/([A-Za-z])'([A-Za-z])(?=$|[\s,;/&])/g, "$1.$2")
      .replace(/'/g, "")
  ).trim();
  if (!stripped) return null;

  const upperWhole = stripped.toUpperCase().replace(/\s+/g, " ");
  if (PLACEHOLDERS.has(upperWhole)) return null;

  const rawTokens = stripped
    .split(/\s*[,;&]\s*|\s+\/\s+|\s+\bAND\b\s+|\s+/i)
    .filter(Boolean)
    .flatMap(splitSlashList);
  if (rawTokens.length === 0) return null;

  // `N O G`: a symbol typed one letter at a time — still check PLACEHOLDERS after joining (`N O N E`, `N A`).
  if (rawTokens.length > 1 && rawTokens.every((token) => /^[A-Za-z]$/.test(token))) {
    const joined = rawTokens.join("").toUpperCase();
    return SYMBOL.test(joined) && !PLACEHOLDERS.has(joined) ? joined : null;
  }

  if (rawTokens.length === 1) {
    return normalizeSymbolToken(rawTokens[0]!);
  }

  // Reject multi-word non-ticker prose (`SEE FOOTNOTE 1`, `NO TICKER`, `NOT LISTED`, `SEE NOTE`, `NO DATA`):
  // every entry in a genuine multi-symbol list must be a valid non-placeholder ticker, and whitespace-only
  // prose lead words cannot be mistaken for a multi-class symbol pair.
  const hasExplicitListDelimiter = /[,;&/]|\bAND\b/i.test(stripped);
  const firstUpper = rawTokens[0]!.toUpperCase();
  if (!hasExplicitListDelimiter && MULTI_WORD_PROSE_PREFIXES.has(firstUpper)) {
    return null;
  }

  const normalized = rawTokens.map(normalizeSymbolToken);
  if (normalized.some((token) => token === null)) return null;
  return normalized[0] ?? null;
}

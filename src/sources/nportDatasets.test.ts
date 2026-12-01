import { deflateRawSync } from "node:zlib";

import type { SecHttp } from "./http";
import { fetchNportMembers, listNportMembers, listNportQuarters } from "./nportDatasets";

/** Build a minimal valid ZIP archive with one deflated or stored entry. */
function buildSingleFileZip(
  name: string,
  content: Buffer,
  options: { method?: 0 | 8; declaredUncompressedSize?: number } = {},
): Buffer {
  const method = options.method ?? 8;
  const payload = method === 8 ? deflateRawSync(content) : content;
  const nameBuf = Buffer.from(name, "utf8");
  const uncompressedSize = options.declaredUncompressedSize ?? content.byteLength;

  const localHeader = Buffer.alloc(30 + nameBuf.byteLength);
  localHeader.write("PK\x03\x04", 0, "binary");
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(method, 8);
  localHeader.writeUInt32LE(payload.byteLength, 18);
  localHeader.writeUInt32LE(uncompressedSize, 22);
  localHeader.writeUInt16LE(nameBuf.byteLength, 26);
  localHeader.writeUInt16LE(0, 28);
  nameBuf.copy(localHeader, 30);

  const centralOffset = localHeader.byteLength + payload.byteLength;
  const centralHeader = Buffer.alloc(46 + nameBuf.byteLength);
  centralHeader.write("PK\x01\x02", 0, "binary");
  centralHeader.writeUInt16LE(20, 4);
  centralHeader.writeUInt16LE(20, 6);
  centralHeader.writeUInt16LE(method, 10);
  centralHeader.writeUInt32LE(payload.byteLength, 20);
  centralHeader.writeUInt32LE(uncompressedSize, 24);
  centralHeader.writeUInt16LE(nameBuf.byteLength, 28);
  centralHeader.writeUInt16LE(0, 30);
  centralHeader.writeUInt16LE(0, 32);
  centralHeader.writeUInt32LE(0, 42);
  nameBuf.copy(centralHeader, 46);

  const eocd = Buffer.alloc(22);
  eocd.write("PK\x05\x06", 0, "binary");
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralHeader.byteLength, 12);
  eocd.writeUInt32LE(centralOffset, 16);

  return Buffer.concat([localHeader, payload, centralHeader, eocd]);
}

function rangeHttpFor(archive: Buffer): SecHttp {
  return {
    get: async () => archive,
    getRange: async (_url, range) => {
      const suffixMatch = /^bytes=-(\d+)$/.exec(range);
      if (suffixMatch) {
        const size = Number(suffixMatch[1]);
        const start = Math.max(0, archive.byteLength - size);
        return { body: archive.subarray(start), totalBytes: archive.byteLength };
      }
      const spanMatch = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (!spanMatch) throw new Error(`unexpected range ${range}`);
      const start = Number(spanMatch[1]);
      const end = Number(spanMatch[2]);
      return { body: archive.subarray(start, end + 1), totalBytes: archive.byteLength };
    },
  };
}

describe("nportDatasets", () => {
  it("accepts only https://www.sec.gov links in listNportQuarters and rejects foreign or non-HTTPS origins", async () => {
    const html = `
      <a href="/files/dera/data/form-n-port-data-sets/2025q1_nport.zip">valid relative</a>
      <a href="https://www.sec.gov/files/dera/data/form-n-port-data-sets/2025q2_nport.zip">valid absolute</a>
      <a href="https://evil.example/2025q3_nport.zip">evil absolute</a>
      <a href="//evil.example/2025q4_nport.zip">evil protocol-relative</a>
      <a href="http://www.sec.gov/files/dera/data/form-n-port-data-sets/2024q4_nport.zip">downgraded http</a>
    `;
    const http: SecHttp = { get: async () => Buffer.from(html, "utf8") };

    const quarters = await listNportQuarters(http);

    expect(quarters).toEqual([
      {
        year: 2025,
        quarter: 1,
        url: "https://www.sec.gov/files/dera/data/form-n-port-data-sets/2025q1_nport.zip",
      },
      {
        year: 2025,
        quarter: 2,
        url: "https://www.sec.gov/files/dera/data/form-n-port-data-sets/2025q2_nport.zip",
      },
    ]);
  });

  it("rejects truncated central directory entries with descriptive errors instead of out-of-bounds reads", async () => {
    // EOCD claims 1 entry with a truncated 20-byte central directory header.
    const truncatedHeader = Buffer.alloc(20);
    truncatedHeader.write("PK\x01\x02", 0, "binary");
    const eocd = Buffer.alloc(22);
    eocd.write("PK\x05\x06", 0, "binary");
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(truncatedHeader.byteLength, 12);
    eocd.writeUInt32LE(0, 16);
    const badTail = Buffer.concat([truncatedHeader, eocd]);

    await expect(
      listNportMembers(rangeHttpFor(badTail), "https://www.sec.gov/fake.zip"),
    ).rejects.toThrow(/truncated central directory/);
  });

  it("inflates a valid member and enforces maxUncompressedBytes against oversized entries", async () => {
    const content = Buffer.from("HOLDING_ID\tISSUER_CUSIP\n1\t037833100\n", "utf8");
    const archive = buildSingleFileZip("FUND_REPORTED_HOLDING.tsv", content);
    const http = rangeHttpFor(archive);

    const members = await fetchNportMembers(
      http,
      "https://www.sec.gov/2025q1_nport.zip",
      ["FUND_REPORTED_HOLDING.tsv"],
    );
    expect(members.get("FUND_REPORTED_HOLDING.tsv")?.toString("utf8")).toBe(content.toString("utf8"));

    await expect(
      fetchNportMembers(
        http,
        "https://www.sec.gov/2025q1_nport.zip",
        ["FUND_REPORTED_HOLDING.tsv"],
        { maxUncompressedBytes: 10 },
      ),
    ).rejects.toThrow(/exceeds limit/);
  });
});

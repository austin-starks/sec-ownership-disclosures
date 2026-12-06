import { parseEdgarOwnershipSubmission, SEC_ACCEPTANCE_AVAILABILITY_SOURCE } from "./form4Xml";

function header(accession: string, acceptance: string, type: string): string {
  return [
    `<SEC-DOCUMENT>${accession}.txt : 20260911`,
    `<SEC-HEADER>${accession}.hdr.sgml : 20260911`,
    `<ACCEPTANCE-DATETIME>${acceptance}`,
    `ACCESSION NUMBER:\t\t${accession}`,
    `CONFORMED SUBMISSION TYPE:\t${type}`,
    "PUBLIC DOCUMENT COUNT:\t\t1",
    "FILED AS OF DATE:\t\t20260911",
    "</SEC-HEADER>",
  ].join("\n");
}

/** Trimmed from accession 0001669943-26-000021 (Anterix 4/A), accepted 2026-09-11 12:07:08 ET. */
const ANTERIX_4A = `${header("0001669943-26-000021", "20260911120708", "4/A")}
<DOCUMENT>
<TYPE>4/A
<TEXT>
<XML>
<?xml version="1.0"?>
<ownershipDocument>
    <schemaVersion>X0609</schemaVersion>
    <documentType>4/A</documentType>
    <periodOfReport>2026-09-08</periodOfReport>
    <dateOfOriginalSubmission>2026-09-08</dateOfOriginalSubmission>
    <issuer>
        <issuerCik>0001304492</issuerCik>
        <issuerName>Anterix Inc.</issuerName>
        <issuerTradingSymbol>ATEX</issuerTradingSymbol>
    </issuer>
    <reportingOwner>
        <reportingOwnerId>
            <rptOwnerCik>0001669943</rptOwnerCik>
            <rptOwnerName>Ashe Gena L</rptOwnerName>
        </reportingOwnerId>
        <reportingOwnerRelationship>
            <isDirector>0</isDirector>
            <isOfficer>1</isOfficer>
            <isTenPercentOwner>0</isTenPercentOwner>
            <isOther>0</isOther>
            <officerTitle>Chief Legal Officer &amp; Corp Sec</officerTitle>
        </reportingOwnerRelationship>
    </reportingOwner>
    <aff10b5One>0</aff10b5One>
    <nonDerivativeTable>
        <nonDerivativeTransaction>
            <securityTitle><value>Common Stock</value></securityTitle>
            <transactionDate><value>2026-09-08</value></transactionDate>
            <transactionCoding>
                <transactionFormType>4</transactionFormType>
                <transactionCode>S</transactionCode>
                <equitySwapInvolved>0</equitySwapInvolved>
            </transactionCoding>
            <transactionAmounts>
                <transactionShares><value>293</value></transactionShares>
                <transactionPricePerShare><value>85.44</value></transactionPricePerShare>
                <transactionAcquiredDisposedCode><value>D</value></transactionAcquiredDisposedCode>
            </transactionAmounts>
            <postTransactionAmounts>
                <sharesOwnedFollowingTransaction><value>9238</value></sharesOwnedFollowingTransaction>
            </postTransactionAmounts>
            <ownershipNature>
                <directOrIndirectOwnership><value>D</value></directOrIndirectOwnership>
            </ownershipNature>
        </nonDerivativeTransaction>
        <nonDerivativeTransaction>
            <securityTitle><value>Common Stock</value></securityTitle>
            <transactionDate><value>2026-09-08</value></transactionDate>
            <transactionCoding>
                <transactionFormType>4</transactionFormType>
                <transactionCode>F</transactionCode>
                <equitySwapInvolved>0</equitySwapInvolved>
            </transactionCoding>
            <transactionAmounts>
                <transactionShares><value>2769</value><footnoteId id="F1"/></transactionShares>
                <transactionPricePerShare><value>86.27</value></transactionPricePerShare>
                <transactionAcquiredDisposedCode><value>D</value></transactionAcquiredDisposedCode>
            </transactionAmounts>
            <postTransactionAmounts>
                <sharesOwnedFollowingTransaction><value>13302</value></sharesOwnedFollowingTransaction>
            </postTransactionAmounts>
            <ownershipNature>
                <directOrIndirectOwnership><value>D</value></directOrIndirectOwnership>
            </ownershipNature>
        </nonDerivativeTransaction>
    </nonDerivativeTable>
    <derivativeTable>
        <derivativeTransaction>
            <securityTitle><value>Stock Option (Right to Buy)</value></securityTitle>
            <conversionOrExercisePrice><value>34.96</value></conversionOrExercisePrice>
            <transactionDate><value>2026-09-08</value></transactionDate>
            <transactionCoding>
                <transactionFormType>4</transactionFormType>
                <transactionCode>M</transactionCode>
                <equitySwapInvolved>0</equitySwapInvolved>
            </transactionCoding>
            <transactionAmounts>
                <transactionShares><value>6833</value></transactionShares>
                <transactionPricePerShare><value>0</value></transactionPricePerShare>
                <transactionAcquiredDisposedCode><value>D</value></transactionAcquiredDisposedCode>
            </transactionAmounts>
            <exerciseDate><footnoteId id="F2"/></exerciseDate>
            <expirationDate><value>2035-05-20</value></expirationDate>
            <underlyingSecurity>
                <underlyingSecurityTitle><value>Common Stock</value></underlyingSecurityTitle>
                <underlyingSecurityShares><value>6833</value></underlyingSecurityShares>
            </underlyingSecurity>
            <postTransactionAmounts>
                <sharesOwnedFollowingTransaction><value>35658</value></sharesOwnedFollowingTransaction>
            </postTransactionAmounts>
            <ownershipNature>
                <directOrIndirectOwnership><value>D</value></directOrIndirectOwnership>
            </ownershipNature>
        </derivativeTransaction>
    </derivativeTable>
</ownershipDocument>
</XML>
</TEXT>
</DOCUMENT>
</SEC-DOCUMENT>`;

/** A joint filing in the shape of 0000905148-26-004140, with a value-denominated derivative transaction per the v5.1 schema. */
const JOINT_4 = `${header("0000000000-26-000001", "20260911173000", "4")}
<XML>
<ownershipDocument>
    <documentType>4</documentType>
    <periodOfReport>2026-09-10</periodOfReport>
    <issuer>
        <issuerCik>0000000001</issuerCik>
        <issuerName>Example Issuer Corp</issuerName>
        <issuerTradingSymbol></issuerTradingSymbol>
    </issuer>
    <reportingOwner>
        <reportingOwnerId><rptOwnerCik>0002151490</rptOwnerCik><rptOwnerName>Fund GP LLC</rptOwnerName></reportingOwnerId>
        <reportingOwnerRelationship>
            <isDirector>false</isDirector>
            <isTenPercentOwner>true</isTenPercentOwner>
            <isOther>true</isOther>
            <otherText>Member of 13(d) group</otherText>
        </reportingOwnerRelationship>
    </reportingOwner>
    <reportingOwner>
        <reportingOwnerId><rptOwnerCik>0001698097</rptOwnerCik><rptOwnerName>Fund LP</rptOwnerName></reportingOwnerId>
        <reportingOwnerRelationship><isTenPercentOwner>true</isTenPercentOwner></reportingOwnerRelationship>
    </reportingOwner>
    <derivativeTable>
        <derivativeTransaction>
            <securityTitle><value>Total Return Swap</value></securityTitle>
            <conversionOrExercisePrice><footnoteId id="F1"/></conversionOrExercisePrice>
            <transactionDate><value>2026-09-10-04:00</value></transactionDate>
            <deemedExecutionDate><value>2026-09-09</value></deemedExecutionDate>
            <transactionCoding>
                <transactionFormType>4</transactionFormType>
                <transactionCode>J</transactionCode>
                <equitySwapInvolved>1</equitySwapInvolved>
            </transactionCoding>
            <transactionAmounts>
                <transactionTotalValue><value>2500000</value></transactionTotalValue>
                <transactionPricePerShare><footnoteId id="F2"/></transactionPricePerShare>
                <transactionAcquiredDisposedCode><value>A</value></transactionAcquiredDisposedCode>
            </transactionAmounts>
            <exerciseDate><value>2026-09-10</value></exerciseDate>
            <expirationDate><value>2027-09-10</value></expirationDate>
            <underlyingSecurity>
                <underlyingSecurityTitle><value>Common Stock</value></underlyingSecurityTitle>
            </underlyingSecurity>
            <postTransactionAmounts>
                <sharesOwnedFollowingTransaction><value>0</value></sharesOwnedFollowingTransaction>
            </postTransactionAmounts>
            <ownershipNature>
                <directOrIndirectOwnership><value>I</value></directOrIndirectOwnership>
                <natureOfOwnership><value>See Footnote</value><footnoteId id="F3"/></natureOfOwnership>
            </ownershipNature>
        </derivativeTransaction>
    </derivativeTable>
</ownershipDocument>
</XML>`;

describe("form4Xml", () => {
  it("reads an amended Form 4 into filing and transaction rows available one minute after acceptance", () => {
    const { filings, transactions } = parseEdgarOwnershipSubmission(ANTERIX_4A, "sec/filings/raw.txt");
    const availableAt = new Date("2026-09-11T16:08:08.000Z");
    expect(filings).toEqual([
      {
        accession: "0001669943-26-000021",
        formType: "4/A",
        filingDate: "2026-09-11",
        availableAt,
        availabilitySource: SEC_ACCEPTANCE_AVAILABILITY_SOURCE,
        periodOfReport: "2026-09-08",
        dateOfOriginalSubmission: "2026-09-08",
        issuerCik: "0001304492",
        issuerName: "Anterix Inc.",
        issuerTicker: "ATEX",
        resolvedTicker: "ATEX",
        ownerCik: "0001669943",
        ownerName: "Ashe Gena L",
        isDirector: false,
        isOfficer: true,
        isTenPercentOwner: false,
        isOther: false,
        officerTitle: "Chief Legal Officer & Corp Sec",
        ownerRelationshipText: null,
        aff10b5One: false,
        rawArchiveKey: "sec/filings/raw.txt",
        isCeo: false,
        ceoTitleRule: "ceo-title2",
      },
    ]);
    expect(transactions.map((row) => [row.rowKind, row.rowSk, row.transactionCode, row.shares, row.pricePerShare])).toEqual([
      ["nonderiv", "1", "S", 293, 85.44],
      ["nonderiv", "2", "F", 2769, 86.27],
      ["deriv", "1", "M", 6833, 0],
    ]);
    expect(transactions[2]).toMatchObject({
      availableAt,
      transactionDate: "2026-09-08",
      acquiredDisposed: "D",
      sharesOwnedFollowing: 35658,
      exercisePrice: 34.96,
      exerciseDate: null,
      expirationDate: "2035-05-20",
      underlyingTitle: "Common Stock",
      underlyingShares: 6833,
      totalValue: null,
    });
    expect(transactions[0]).toMatchObject({ exercisePrice: null, underlyingShares: null, deemedExecutionDate: null });
  });

  it("gives each joint filer a filing row, writes transactions once, and reads value-denominated derivatives", () => {
    const { filings, transactions } = parseEdgarOwnershipSubmission(JOINT_4, "raw");
    expect(filings.map((row) => [row.ownerCik, row.isTenPercentOwner, row.isOther, row.ownerRelationshipText])).toEqual([
      ["0002151490", true, true, "Member of 13(d) group"],
      ["0001698097", true, false, null],
    ]);
    expect(filings[0]).toMatchObject({ issuerTicker: null, aff10b5One: null, dateOfOriginalSubmission: null });
    expect(transactions).toHaveLength(1);
    expect(transactions[0]).toMatchObject({
      transactionDate: "2026-09-10",
      deemedExecutionDate: "2026-09-09",
      equitySwapInvolved: true,
      shares: null,
      totalValue: 2500000,
      pricePerShare: null,
      exercisePrice: null,
      underlyingShares: null,
      directIndirect: "I",
      natureOfOwnership: "See Footnote",
    });
  });

  it("marks a filer CEO from the officer title printed on this filing", () => {
    const titled = (title: string) =>
      parseEdgarOwnershipSubmission(ANTERIX_4A.replace("Chief Legal Officer &amp; Corp Sec", title), "raw").filings[0];
    expect(titled("President &amp; Chief Executive Officer")).toMatchObject({ isCeo: true, ceoTitleRule: "ceo-title2" });
    expect(titled("CEO-Designate")).toMatchObject({ isCeo: false, ceoTitleRule: "ceo-title2" });
    expect(titled("CEO, Americas")).toMatchObject({ isCeo: false, ceoTitleRule: "ceo-title2" });
    // Joint filers without an officer title are never CEO.
    expect(parseEdgarOwnershipSubmission(JOINT_4, "raw").filings.map((row) => row.isCeo)).toEqual([false, false]);
  });

  it("refuses a submission without an acceptance time or an ownership document", () => {
    expect(() => parseEdgarOwnershipSubmission(ANTERIX_4A.replace(/<ACCEPTANCE-DATETIME>\d+\n/, ""), "raw")).toThrow(
      "EDGAR submission header is missing ACCEPTANCE-DATETIME"
    );
    expect(() => parseEdgarOwnershipSubmission(header("0000000000-26-000002", "20260911120708", "4"), "raw")).toThrow(
      "EDGAR submission 0000000000-26-000002 has no ownershipDocument"
    );
  });

  it("searches for </ownershipDocument> after <ownershipDocument> when a stray closing tag precedes it", () => {
    const withPrecedingCloseTag = ANTERIX_4A.replace(
      "<XML>",
      "<!-- stray </ownershipDocument> before the real XML -->\n<XML>",
    );
    const parsed = parseEdgarOwnershipSubmission(withPrecedingCloseTag, "raw");
    expect(parsed.filings).toHaveLength(1);
    expect(parsed.transactions).toHaveLength(3);
  });

  it("locates <ownershipDocument> inside <XML> even when a preceding header or comment mentions <ownershipDocument", () => {
    const withPrecedingOpenTagInComment = ANTERIX_4A.replace(
      "<XML>",
      "<!-- note mentioning <ownershipDocument> before the real XML -->\n<XML>",
    );
    const parsedFromComment = parseEdgarOwnershipSubmission(withPrecedingOpenTagInComment, "raw");
    expect(parsedFromComment.filings).toHaveLength(1);
    expect(parsedFromComment.filings[0]?.issuerTicker).toBe("ATEX");
    expect(parsedFromComment.transactions).toHaveLength(3);

    const withPrecedingOpenTagInHeader = ANTERIX_4A.replace(
      "</SEC-HEADER>",
      "COMPANY COMMENT:\tSee <ownershipDocument format\n</SEC-HEADER>",
    );
    const parsedFromHeader = parseEdgarOwnershipSubmission(withPrecedingOpenTagInHeader, "raw");
    expect(parsedFromHeader.filings).toHaveLength(1);
    expect(parsedFromHeader.filings[0]?.issuerTicker).toBe("ATEX");
    expect(parsedFromHeader.transactions).toHaveLength(3);

    // Multiple <XML> blocks: skip an earlier non-ownership XML exhibit.
    const withEarlierXmlExhibit = ANTERIX_4A.replace(
      "<DOCUMENT>",
      "<DOCUMENT>\n<TYPE>EX-99\n<TEXT>\n<XML>\n<exhibit>See <ownershipDocumentExample/></exhibit>\n</XML>\n</TEXT>\n</DOCUMENT>\n<DOCUMENT>",
    );
    const parsedWithExhibit = parseEdgarOwnershipSubmission(withEarlierXmlExhibit, "raw");
    expect(parsedWithExhibit.filings).toHaveLength(1);
    expect(parsedWithExhibit.transactions).toHaveLength(3);
  });

  it("continues to parse direct raw XML input without an <XML> wrapper", () => {
    const withoutXmlWrapper = ANTERIX_4A
      .replace("<DOCUMENT>\n<TYPE>4/A\n<TEXT>\n<XML>\n", "")
      .replace("\n</XML>\n</TEXT>\n</DOCUMENT>\n</SEC-DOCUMENT>", "");
    const parsed = parseEdgarOwnershipSubmission(withoutXmlWrapper, "raw");
    expect(parsed.filings).toHaveLength(1);
    expect(parsed.filings[0]?.issuerTicker).toBe("ATEX");
    expect(parsed.transactions).toHaveLength(3);
  });

  it("ignores CDATA sections containing </ownershipDocument> or <!-- and supports whitespace in closing tag", () => {
    const withCdataAndSpacedClose = ANTERIX_4A
      .replace(
        "<aff10b5One>0</aff10b5One>",
        "<aff10b5One>0</aff10b5One>\n    <remarks><![CDATA[contains </ownershipDocument> and unclosed <!-- comment]]></remarks>",
      )
      .replace("</ownershipDocument>", "</ownershipDocument  >");
    const parsed = parseEdgarOwnershipSubmission(withCdataAndSpacedClose, "raw");
    expect(parsed.filings).toHaveLength(1);
    expect(parsed.filings[0]?.issuerTicker).toBe("ATEX");
    expect(parsed.transactions).toHaveLength(3);
  });

  it("ignores an unclosed <XML> mention in a preceding exhibit document or prose", () => {
    const withUnclosedExhibitXml = ANTERIX_4A.replace(
      "<DOCUMENT>",
      "<DOCUMENT>\n<TYPE>EX-99\n<TEXT>\nSee <XML> and <ownershipDocument> example (no closing tag)\n</TEXT>\n</DOCUMENT>\n<DOCUMENT>",
    );
    const parsedExhibit = parseEdgarOwnershipSubmission(withUnclosedExhibitXml, "raw");
    expect(parsedExhibit.filings).toHaveLength(1);
    expect(parsedExhibit.filings[0]?.issuerTicker).toBe("ATEX");
    expect(parsedExhibit.transactions).toHaveLength(3);

    // Also works without <DOCUMENT> wrappers when an unclosed <XML> appears before the real <XML>.
    const withUnclosedProseXml = JOINT_4.replace(
      "<XML>",
      "Note: <XML> <ownershipDocument> preview\n<XML>",
    );
    const parsedProse = parseEdgarOwnershipSubmission(withUnclosedProseXml, "raw");
    expect(parsedProse.filings).toHaveLength(2);
    expect(parsedProse.transactions).toHaveLength(1);
  });

  it("allows blank or omitted issuerName and rptOwnerName when valid CIKs are present (Trupanion 2020 shape)", () => {
    const trupanionBlankNames = `${header("0001371285-20-000042", "20200615163512", "4")}
<DOCUMENT>
<TYPE>4
<TEXT>
<XML>
<?xml version="1.0"?>
<ownershipDocument>
    <schemaVersion>X0306</schemaVersion>
    <documentType>4</documentType>
    <periodOfReport>2020-06-12</periodOfReport>
    <issuer>
        <issuerCik>0001371285</issuerCik>
        <issuerName>   </issuerName>
        <issuerTradingSymbol>TRUP</issuerTradingSymbol>
    </issuer>
    <reportingOwner>
        <reportingOwnerId>
            <rptOwnerCik>0001610754</rptOwnerCik>
            <rptOwnerName></rptOwnerName>
        </reportingOwnerId>
        <reportingOwnerRelationship>
            <isDirector>1</isDirector>
            <isOfficer>0</isOfficer>
            <isTenPercentOwner>0</isTenPercentOwner>
            <isOther>0</isOther>
        </reportingOwnerRelationship>
    </reportingOwner>
    <nonDerivativeTable>
        <nonDerivativeTransaction>
            <securityTitle><value>Common Stock</value></securityTitle>
            <transactionDate><value>2020-06-12</value></transactionDate>
            <transactionCoding>
                <transactionFormType>4</transactionFormType>
                <transactionCode>P</transactionCode>
                <equitySwapInvolved>0</equitySwapInvolved>
            </transactionCoding>
            <transactionAmounts>
                <transactionShares><value>1000</value></transactionShares>
                <transactionPricePerShare><value>38.50</value></transactionPricePerShare>
                <transactionAcquiredDisposedCode><value>A</value></transactionAcquiredDisposedCode>
            </transactionAmounts>
            <postTransactionAmounts>
                <sharesOwnedFollowingTransaction><value>15000</value></sharesOwnedFollowingTransaction>
            </postTransactionAmounts>
            <ownershipNature>
                <directOrIndirectOwnership><value>D</value></directOrIndirectOwnership>
            </ownershipNature>
        </nonDerivativeTransaction>
    </nonDerivativeTable>
</ownershipDocument>
</XML>
</TEXT>
</DOCUMENT>
</SEC-DOCUMENT>`;

    const parsedBlank = parseEdgarOwnershipSubmission(trupanionBlankNames, "raw/trupanion-2020.txt");
    expect(parsedBlank.filings).toHaveLength(1);
    expect(parsedBlank.filings[0]).toMatchObject({
      accession: "0001371285-20-000042",
      formType: "4",
      issuerCik: "0001371285",
      issuerName: null,
      issuerTicker: "TRUP",
      resolvedTicker: "TRUP",
      ownerCik: "0001610754",
      ownerName: null,
      isDirector: true,
    });
    expect(parsedBlank.transactions).toHaveLength(1);
    expect(parsedBlank.transactions[0]).toMatchObject({
      accession: "0001371285-20-000042",
      issuerCik: "0001371285",
      transactionCode: "P",
      shares: 1000,
      pricePerShare: 38.5,
    });

    // Also accepts completely omitted <issuerName> and <rptOwnerName> elements.
    const omittedNames = trupanionBlankNames
      .replace("<issuerName>   </issuerName>", "")
      .replace("<rptOwnerName></rptOwnerName>", "");
    const parsedOmitted = parseEdgarOwnershipSubmission(omittedNames, "raw/trupanion-omitted.txt");
    expect(parsedOmitted.filings[0]).toMatchObject({
      issuerCik: "0001371285",
      issuerName: null,
      ownerCik: "0001610754",
      ownerName: null,
    });
  });

  it("still rejects submissions missing required identifiers (documentType, issuerCik, rptOwnerCik)", () => {
    expect(() =>
      parseEdgarOwnershipSubmission(ANTERIX_4A.replace("<documentType>4/A</documentType>", "<documentType></documentType>"), "raw"),
    ).toThrow(/missing documentType or issuerCik/);
    expect(() =>
      parseEdgarOwnershipSubmission(ANTERIX_4A.replace("<issuerCik>0001304492</issuerCik>", "<issuerCik>  </issuerCik>"), "raw"),
    ).toThrow(/missing documentType or issuerCik/);
    expect(() =>
      parseEdgarOwnershipSubmission(ANTERIX_4A.replace("<rptOwnerCik>0001669943</rptOwnerCik>", "<rptOwnerCik></rptOwnerCik>"), "raw"),
    ).toThrow(/owner without CIK/);
  });
});

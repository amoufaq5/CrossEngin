import { describe, expect, it } from "vitest";

import {
  BankStatementUnreadable,
  parseBankCsv,
  parseBankStatement,
  parseCamt053,
  parseMt940,
} from "./bank-statements.js";

const CAMT = `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02">
  <BkToCstmrStmt>
    <GrpHdr><MsgId>M1</MsgId></GrpHdr>
    <Stmt>
      <Id>S1</Id>
      <Acct><Id><IBAN>DE89370400440532013000</IBAN></Id><Ccy>EUR</Ccy></Acct>
      <Ntry>
        <NtryRef>E1</NtryRef>
        <Amt Ccy="EUR">1250.00</Amt>
        <CdtDbtInd>CRDT</CdtDbtInd>
        <Sts>BOOK</Sts>
        <BookgDt><Dt>2026-12-10</Dt></BookgDt>
        <ValDt><Dt>2026-12-11</Dt></ValDt>
        <AcctSvcrRef>BANK-0001</AcctSvcrRef>
        <NtryDtls><TxDtls>
          <Refs><EndToEndId>INV-2026-00042</EndToEndId></Refs>
          <RltdPties><Dbtr><Nm>Acme &amp; Sons</Nm></Dbtr></RltdPties>
          <RmtInf><Ustrd>Invoice INV-2026-00042</Ustrd></RmtInf>
        </TxDtls></NtryDtls>
      </Ntry>
      <Ntry>
        <Amt Ccy="EUR">80.5</Amt>
        <CdtDbtInd>DBIT</CdtDbtInd>
        <Sts>BOOK</Sts>
        <BookgDt><DtTm>2026-12-11T09:30:00</DtTm></BookgDt>
        <NtryDtls><TxDtls>
          <Refs><EndToEndId>NOTPROVIDED</EndToEndId></Refs>
          <RltdPties><Cdtr><Nm>Office Supplies Ltd</Nm></Cdtr></RltdPties>
          <RmtInf><Strd><CdtrRefInf><Ref>BILL-77</Ref></CdtrRefInf></Strd></RmtInf>
        </TxDtls></NtryDtls>
      </Ntry>
      <Ntry>
        <Amt Ccy="EUR">5.00</Amt>
        <CdtDbtInd>DBIT</CdtDbtInd>
        <Sts>PDNG</Sts>
        <BookgDt><Dt>2026-12-12</Dt></BookgDt>
      </Ntry>
    </Stmt>
  </BkToCstmrStmt>
</Document>`;

describe("parseCamt053", () => {
  it("reads booked entries signed by their indicator, with the bank's own id", () => {
    const s = parseCamt053(CAMT);
    expect(s).toMatchObject({
      format: "camt053",
      accountIdentifier: "DE89370400440532013000",
      currency: "EUR",
      skippedNotBooked: 1,
    });
    expect(s.lines).toHaveLength(2);
    expect(s.lines[0]).toEqual({
      externalId: "BANK-0001",
      bookingDate: "2026-12-10",
      valueDate: "2026-12-11",
      amount: "1250.00",
      currency: "EUR",
      description: "Invoice INV-2026-00042",
      counterparty: "Acme & Sons",
      reference: "INV-2026-00042",
    });
    expect(s.lines[1]).toMatchObject({
      amount: "-80.50",
      bookingDate: "2026-12-11",
      reference: "BILL-77",
      counterparty: "Office Supplies Ltd",
    });
    expect(s.lines[1]?.externalId).toMatch(/^fp:[0-9a-f]{32}:1$/);
  });

  it("gives the same fingerprint on a re-import, and different ones to identical lines in one file", () => {
    const twice = CAMT.replace(
      "</Stmt>",
      `${/<Ntry>\s*<Amt Ccy="EUR">80\.5[\s\S]*?<\/Ntry>/.exec(CAMT)?.[0] ?? ""}</Stmt>`,
    );
    const a = parseCamt053(twice);
    const b = parseCamt053(twice);
    expect(a.lines.map((l) => l.externalId)).toEqual(b.lines.map((l) => l.externalId));
    expect(a.lines.filter((l) => l.amount === "-80.50").map((l) => l.externalId.slice(-2))).toEqual(
      [":1", ":2"],
    );
  });

  it("refuses the whole file for one unreadable entry, or for two accounts", () => {
    expect(() => parseCamt053(CAMT.replace("1250.00", "1250.005"))).toThrow(
      BankStatementUnreadable,
    );
    expect(() => parseCamt053(CAMT.replace("<CdtDbtInd>CRDT</CdtDbtInd>", ""))).toThrow(
      /credit\/debit/,
    );
    expect(() => parseCamt053(CAMT.replace("2026-12-10", "2026-02-30"))).toThrow(/date/);
    const two = CAMT.replace(
      "</Stmt>",
      `</Stmt><Stmt><Acct><Id><IBAN>GB00OTHER</IBAN></Id></Acct></Stmt>`,
    );
    expect(() => parseCamt053(two)).toThrow(/more than one account/);
    expect(() => parseCamt053("<Document/>")).toThrow(/not a CAMT.053/);
  });
});

const MT940 = `{1:F01BANKDEFFXXXX0000000000}{2:I940BANKDEFFXXXXN}{4:
:20:STMT-1
:25:DE89370400440532013000
:28C:00001/001
:60F:C261209EUR1000,00
:61:2612101210C1250,00NTRFINV-2026-00042//BANK-0001
:86:Acme Sons?20Invoice INV-2026-00042
:61:2612111211D80,5NTRFNONREF//BANK-0002
:86:Office Supplies Ltd
:61:2612311231RC10,00NTRFNONREF
:62F:C261231EUR2159,50
-}`;

describe("parseMt940", () => {
  it("reads each :61: line with its :86: details, and the account and currency", () => {
    const s = parseMt940(MT940);
    expect(s).toMatchObject({
      format: "mt940",
      accountIdentifier: "DE89370400440532013000",
      currency: "EUR",
    });
    expect(
      s.lines.map((l) => [
        l.externalId.startsWith("fp:") ? "fp" : l.externalId,
        l.bookingDate,
        l.amount,
        l.reference,
      ]),
    ).toEqual([
      ["BANK-0001", "2026-12-10", "1250.00", "INV-2026-00042"],
      ["BANK-0002", "2026-12-11", "-80.50", null],
      ["fp", "2026-12-31", "-10.00", null],
    ]);
    expect(s.lines[0]?.description).toBe("Acme Sons Invoice INV-2026-00042");
  });

  it("dates a booking across the year end into the right year", () => {
    const s = parseMt940(":20:X\n:25:A\n:61:2701021231D1,00NTRFNONREF//R1\n");
    expect(s.lines[0]).toMatchObject({ valueDate: "2027-01-02", bookingDate: "2026-12-31" });
  });

  it("refuses an unreadable line and a file that is not MT940", () => {
    expect(() => parseMt940(":20:X\n:61:garbage\n")).toThrow(/not a statement line/);
    expect(() => parseMt940("hello")).toThrow(/not an MT940/);
  });
});

describe("parseBankCsv", () => {
  it("reads a signed amount column or a credit/debit pair", () => {
    const signed = parseBankCsv(
      "Date,Description,Amount,Reference,Id\n2026-12-10,Acme,1250.00,INV-1,T1\n2026-12-11,Rent,-900,,T2\n",
    );
    expect(signed.lines.map((l) => [l.externalId, l.amount, l.reference])).toEqual([
      ["T1", "1250.00", "INV-1"],
      ["T2", "-900.00", null],
    ]);
    const pair = parseBankCsv(
      "booking_date,details,money in,money out\n2026-12-10,Acme,12.5,\n2026-12-11,Rent,,900\n",
    );
    expect(pair.lines.map((l) => l.amount)).toEqual(["12.50", "-900.00"]);
  });

  it("refuses an ambiguous date or amount rather than guessing which reading was meant", () => {
    expect(() => parseBankCsv("date,amount\n03/04/2026,10\n")).toThrow(/row 2.*YYYY-MM-DD/);
    expect(() => parseBankCsv('date,amount\n2026-04-03,"1.234,56"\n')).toThrow(/row 2.*decimal/);
    expect(() => parseBankCsv("date,credit,debit\n2026-04-03,5,6\n")).toThrow(/exactly one/);
    expect(() => parseBankCsv("when,amount\n2026-04-03,5\n")).toThrow(/no date column/);
  });

  it("reads a fils of a three-decimal currency, and refuses a line finer than its own currency (ADR-0528)", () => {
    const kwd = parseBankCsv(
      "date,amount,currency\n2026-12-10,150.145,KWD\n2026-12-11,-0.005,KWD\n",
    );
    expect(kwd.lines.map((l) => l.amount)).toEqual(["150.145", "-0.005"]);
    expect(
      parseBankCsv("date,amount,currency\n2026-12-10,12.50,USD\n").lines.map((l) => l.amount),
    ).toEqual(["12.50"]);
    expect(() =>
      parseBankStatement("csv", "date,amount,currency\n2026-12-10,10.005,USD\n"),
    ).toThrow(/finer than USD's 2 decimal places/);
    expect(() => parseBankStatement("csv", "date,amount,currency\n2026-12-10,1.5,JPY\n")).toThrow(
      /finer than JPY's 0 decimal places/,
    );
    expect(() => parseBankCsv("date,amount\n2026-12-10,1.2345\n")).toThrow(/row 2.*decimal/);
  });

  it("drops a line whose id repeats one earlier in the file, and counts it", () => {
    const s = parseBankStatement("csv", "date,amount,id\n2026-12-10,1,A\n2026-12-10,1,A\n");
    expect(s).toMatchObject({ duplicatesInFile: 1 });
    expect(s.lines).toHaveLength(1);
  });
});

describe("statement balances (ADR-0594)", () => {
  const withBalances = (opening: string, closing: string, extra = "") =>
    CAMT.replace(
      "<Acct><Id><IBAN>DE89370400440532013000</IBAN></Id><Ccy>EUR</Ccy></Acct>",
      `<Acct><Id><IBAN>DE89370400440532013000</IBAN></Id><Ccy>EUR</Ccy></Acct>
      <Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">${opening}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-12-09</Dt></Dt></Bal>
      <Bal><Tp><CdOrPrtry><Cd>CLAV</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">1.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-12-12</Dt></Dt></Bal>
      <Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">${closing}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-12-12</Dt></Dt></Bal>${extra}`,
    );

  it("reads a CAMT statement's booked opening and closing, and whether its booked lines carry one to the other", () => {
    const s = parseCamt053(withBalances("1000.00", "2169.50"));
    expect(s.balances).toEqual([
      {
        statementReference: "S1",
        openingDate: "2026-12-09",
        openingBasis: "opening_day",
        openingBalance: "1000.00",
        closingDate: "2026-12-12",
        closingBalance: "2169.50",
        currency: "EUR",
        linesNet: "1169.50",
        linesCount: 2,
        addsUp: true,
      },
    ]);
    // The pending entry is not a booked line, so it is not in the net either way.
    expect(parseCamt053(withBalances("1000.00", "2164.50")).balances[0]).toMatchObject({
      addsUp: false,
      linesNet: "1169.50",
    });
  });

  it("states no balance for a statement without a booked closing, and refuses an unreadable or doubled one", () => {
    expect(parseCamt053(CAMT).balances).toEqual([]);
    expect(() => parseCamt053(withBalances("1000.00", "2169.505"))).toThrow(
      BankStatementUnreadable,
    );
    expect(() =>
      parseCamt053(
        withBalances("1000.00", "2169.50").replace(
          ">2169.50</Amt><CdtDbtInd>CRDT</CdtDbtInd>",
          ">2169.50</Amt>",
        ),
      ),
    ).toThrow(BankStatementUnreadable);
    const doubled = withBalances(
      "1000.00",
      "2169.50",
      `<Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">9.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-12-12</Dt></Dt></Bal>`,
    );
    expect(() => parseCamt053(doubled)).toThrow(/two booked closing/);
  });

  it("reads an MT940 statement's :60F: and :62F:, refusing a malformed one", () => {
    const s = parseMt940(MT940);
    expect(s.balances).toEqual([
      expect.objectContaining({
        statementReference: "STMT-1/00001/001",
        openingDate: "2026-12-09",
        openingBalance: "1000.00",
        closingDate: "2026-12-31",
        closingBalance: "2159.50",
        currency: "EUR",
        linesCount: 3,
        addsUp: true,
      }),
    ]);
    expect(() =>
      parseMt940(MT940.replace(":62F:C261231EUR2159,50", ":62F:C2612EUR2159,50")),
    ).toThrow(BankStatementUnreadable);
  });

  it("states no balance for a CSV export", () => {
    expect(parseBankCsv("Date,Description,Amount\n2026-12-10,Acme,1.00\n").balances).toEqual([]);
  });

  // ADR-0599: a bank that states only the previous statement's booked closing as each statement's
  // opening (`PRCD`), dated on the previous statement's closing date, never `OPBD`.
  const prcdOnly = (opening: string, openingDate: string, closing: string) =>
    CAMT.replace(
      "<Acct><Id><IBAN>DE89370400440532013000</IBAN></Id><Ccy>EUR</Ccy></Acct>",
      `<Acct><Id><IBAN>DE89370400440532013000</IBAN></Id><Ccy>EUR</Ccy></Acct>
      <Bal><Tp><CdOrPrtry><Cd>PRCD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">${opening}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>${openingDate}</Dt></Dt></Bal>
      <Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">${closing}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-12-12</Dt></Dt></Bal>`,
    );

  it("reads a statement that states only PRCD as its opening, on the previous statement's closing date", () => {
    expect(parseCamt053(prcdOnly("1000.00", "2026-12-08", "2169.50")).balances).toEqual([
      expect.objectContaining({
        openingDate: "2026-12-08",
        openingBalance: "1000.00",
        closingDate: "2026-12-12",
        closingBalance: "2169.50",
        addsUp: true,
        openingBasis: "previous_closing",
      }),
    ]);
  });

  it("records which balance the opening came from, and nothing for MT940 or a statement without one (ADR-0624)", () => {
    const both = prcdOnly("999.00", "2026-12-08", "2169.50").replace(
      "<Bal><Tp><CdOrPrtry><Cd>CLBD</Cd>",
      `<Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">1000.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-12-09</Dt></Dt></Bal>
      <Bal><Tp><CdOrPrtry><Cd>CLBD</Cd>`,
    );
    expect(parseCamt053(both).balances[0]?.openingBasis).toBe("opening_day");
    for (const b of parseMt940(MT940).balances) expect(b.openingBasis).toBeNull();
  });

  it("prefers OPBD to PRCD when a statement states both", () => {
    const both = prcdOnly("999.00", "2026-12-08", "2169.50").replace(
      "<Bal><Tp><CdOrPrtry><Cd>CLBD</Cd>",
      `<Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">1000.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-12-09</Dt></Dt></Bal>
      <Bal><Tp><CdOrPrtry><Cd>CLBD</Cd>`,
    );
    expect(parseCamt053(both).balances[0]).toMatchObject({
      openingDate: "2026-12-09",
      openingBalance: "1000.00",
      addsUp: true,
    });
  });
});

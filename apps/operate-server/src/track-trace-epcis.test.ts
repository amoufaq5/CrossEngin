import type { SupplyChainEvent } from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import {
  buildEpcis12Xml,
  buildEpcis20JsonLd,
  AGGREGATION_CBV_FOR_KIND,
  buildRsdOperation,
  CBV_FOR_KIND,
  EpcUnencodable,
  epcEscape,
  PAYLOAD_FOR_AUTHORITY,
  RSD_SERVICE_FOR_KIND,
  sglnUrn,
  sgtinUrn,
  ssccUrn,
} from "./track-trace-epcis.js";
import { TRACK_TRACE_AUTHORITIES, TRACK_TRACE_EVENT_KINDS } from "./track-trace-model.js";

const EVENT_ID = "tte_0123456789abcdef0123456789abcdef";

function dispatchEvent(over: Partial<SupplyChainEvent> = {}): SupplyChainEvent {
  return {
    kind: "dispatch",
    dedupeKey: "dispatch:Shipment:shp_1",
    occurredAt: "2026-12-17T09:30:00.000Z",
    sourceEntity: "Shipment",
    sourceId: "shp_1",
    reference: "SHP-0001",
    warehouseId: "wh_1",
    location: { gln: "6291100000005", companyPrefixLength: 7, market: "EG" },
    partner: { gln: "6291100000012", companyPrefixLength: 7 },
    decommissionReason: null,
    packs: [
      {
        gtin: "06291100012343",
        companyPrefixLength: 7,
        serial: "SN0001",
        lotNumber: "L1",
        expiresOn: "2028-01-31",
      },
      {
        gtin: "06291100012343",
        companyPrefixLength: 7,
        serial: "A/B&<1>",
        lotNumber: "L1",
        expiresOn: "2028-01-31",
      },
    ],
    ...over,
  };
}

describe("EPC URNs", () => {
  it("moves the indicator digit in front of the item reference and drops the check digit", () => {
    expect(sgtinUrn("06291100012343", 7, "SN0001")).toBe("urn:epc:id:sgtin:6291100.001234.SN0001");
  });

  it("percent-encodes the seven characters an EPC URI may not carry raw", () => {
    expect(epcEscape('A/B&<1>?"%')).toBe("A%2FB%26%3C1%3E%3F%22%25");
    expect(sgtinUrn("06291100012343", 7, "A/B")).toBe("urn:epc:id:sgtin:6291100.001234.A%2FB");
  });

  it("writes a GLN as an SGLN with no extension", () => {
    expect(sglnUrn("6291100000005", 7)).toBe("urn:epc:id:sgln:6291100.00000.0");
  });

  it("refuses an identifier it cannot split", () => {
    expect(() => sgtinUrn("123", 7, "x")).toThrow(EpcUnencodable);
    expect(() => sgtinUrn("06291100012343", 13, "x")).toThrow(EpcUnencodable);
    expect(() => sglnUrn("629110000000", 7)).toThrow(EpcUnencodable);
  });
});

describe("the CBV map", () => {
  it("is total over the event kinds", () => {
    expect(Object.keys(CBV_FOR_KIND).sort()).toEqual([...TRACK_TRACE_EVENT_KINDS].sort());
    expect(Object.keys(RSD_SERVICE_FOR_KIND).sort()).toEqual([...TRACK_TRACE_EVENT_KINDS].sort());
    expect(Object.keys(AGGREGATION_CBV_FOR_KIND).sort()).toEqual(
      [...TRACK_TRACE_EVENT_KINDS].sort(),
    );
    expect(Object.keys(PAYLOAD_FOR_AUTHORITY).sort()).toEqual([...TRACK_TRACE_AUTHORITIES].sort());
  });

  it("decommissions with DELETE and only a dispatch or a return-dispatch transfers ownership", () => {
    expect(CBV_FOR_KIND.decommission.action).toBe("DELETE");
    expect(
      Object.entries(CBV_FOR_KIND)
        .filter(([, v]) => v.transfer)
        .map(([k]) => k)
        .sort(),
    ).toEqual(["dispatch", "return_dispatch"]);
  });
});

describe("EPCIS 1.2 XML (EDA)", () => {
  it("carries the SBDH the EDA publishes and a shipping event with owning-party lists", () => {
    const { body, contentType } = buildEpcis12Xml(dispatchEvent(), EVENT_ID, "6291100000098");
    expect(contentType).toBe("application/xml");
    expect(body).toContain('xmlns:epcis="urn:epcglobal:epcis:xsd:1"');
    expect(body).toContain("<sbdh:HeaderVersion>1.3</sbdh:HeaderVersion>");
    expect(body).toContain('<sbdh:Identifier Authority="GS1">6291100000098</sbdh:Identifier>');
    expect(body).toContain(
      "<sbdh:InstanceIdentifier>0123456789abcdef0123456789abcdef</sbdh:InstanceIdentifier>",
    );
    expect(body).toContain("<bizStep>urn:epcglobal:cbv:bizstep:shipping</bizStep>");
    expect(body).toContain("<disposition>urn:epcglobal:cbv:disp:in_transit</disposition>");
    expect(body).toContain(
      '<source type="urn:epcglobal:cbv:sdt:owning_party">urn:epc:id:sgln:6291100.00000.0</source>',
    );
    expect(body).toContain(
      '<destination type="urn:epcglobal:cbv:sdt:owning_party">urn:epc:id:sgln:6291100.00001.0</destination>',
    );
    expect(body).toContain("<epc>urn:epc:id:sgtin:6291100.001234.A%2FB%26%3C1%3E</epc>");
    expect(body).not.toContain("A/B&<1>");
  });

  it("writes a receipt without source and destination, active", () => {
    const { body } = buildEpcis12Xml(
      dispatchEvent({ kind: "receive", partner: null }),
      EVENT_ID,
      "6291100000098",
    );
    expect(body).toContain("bizstep:receiving");
    expect(body).toContain("disp:active");
    expect(body).not.toContain("sourceList");
  });

  it("names a decommission's disposition by its reason", () => {
    const { body } = buildEpcis12Xml(
      dispatchEvent({ kind: "decommission", partner: null, decommissionReason: "recalled" }),
      EVENT_ID,
      "6291100000098",
    );
    expect(body).toContain("<action>DELETE</action>");
    expect(body).toContain("disp:recalled");
  });

  it("refuses an event whose location, partner or company prefix is not on record", () => {
    expect(() =>
      buildEpcis12Xml(dispatchEvent({ location: null }), EVENT_ID, "6291100000098"),
    ).toThrow(EpcUnencodable);
    expect(() =>
      buildEpcis12Xml(dispatchEvent({ partner: null }), EVENT_ID, "6291100000098"),
    ).toThrow(/TrackTraceParty/);
    const noPrefix = dispatchEvent({
      packs: [
        {
          gtin: "06291100012343",
          companyPrefixLength: null,
          serial: "x",
          lotNumber: "L",
          expiresOn: null,
        },
      ],
    });
    expect(() => buildEpcis12Xml(noPrefix, EVENT_ID, "6291100000098")).toThrow(/company-prefix/);
  });
});

describe("EPCIS 2.0 JSON-LD (Tatmeen reference)", () => {
  it("is a parseable EPCIS 2.0 document with the same event", () => {
    const { body, contentType } = buildEpcis20JsonLd(dispatchEvent(), EVENT_ID, "6291100000098");
    expect(contentType).toBe("application/ld+json");
    const doc = JSON.parse(body) as {
      "@context": string[];
      schemaVersion: string;
      epcisBody: {
        eventList: {
          type: string;
          action: string;
          bizStep: string;
          epcList: string[];
          eventID: string;
          destinationList: unknown[];
        }[];
      };
    };
    expect(doc["@context"][0]).toContain("epcis/2.0.0");
    expect(doc.schemaVersion).toBe("2.0");
    const e = doc.epcisBody.eventList[0]!;
    expect(e.type).toBe("ObjectEvent");
    expect(e.bizStep).toBe("shipping");
    expect(e.epcList).toHaveLength(2);
    expect(e.eventID).toBe("urn:uuid:01234567-89ab-cdef-0123-456789abcdef");
    expect(e.destinationList).toHaveLength(1);
  });
});

describe("RSD reference operation", () => {
  it("names the service by the event kind and lists GTIN, SN, BN and XD per pack", () => {
    const { body } = buildRsdOperation(
      dispatchEvent({ location: { gln: "6291100000005", companyPrefixLength: 7, market: "SA" } }),
      EVENT_ID,
      "6291100000098",
    );
    expect(body.startsWith("<DispatchServiceRequest")).toBe(true);
    expect(body).toContain("<TOGLN>6291100000012</TOGLN>");
    expect(body).toContain(
      "<GTIN>06291100012343</GTIN><SN>SN0001</SN><BN>L1</BN><XD>2028-01-31</XD>",
    );
    expect(body).toContain("<SN>A/B&amp;&lt;1&gt;</SN>");
  });

  it("deactivates with the reason", () => {
    const { body } = buildRsdOperation(
      dispatchEvent({ kind: "decommission", partner: null, decommissionReason: "destroyed" }),
      EVENT_ID,
      "6291100000098",
    );
    expect(body).toContain("<DEACTIVATIONREASON>destroyed</DEACTIVATIONREASON>");
    expect(body).not.toContain("TOGLN");
  });
});

describe("aggregation (cases and pallets, ADR-0549)", () => {
  const PALLET = "062911000000000108";
  const CASE = "062911000000000207";
  const aggregated = (): SupplyChainEvent =>
    dispatchEvent({
      aggregations: [
        {
          sscc: CASE,
          companyPrefixLength: 7,
          level: "case",
          parentSscc: PALLET,
          packKeys: ["06291100012343|SN0001"],
          childSsccs: [],
        },
        {
          sscc: PALLET,
          companyPrefixLength: 7,
          level: "pallet",
          parentSscc: null,
          packKeys: ["06291100012343|A/B&<1>"],
          childSsccs: [CASE],
        },
      ],
    });

  it("writes an SSCC as its EPC URN, the extension digit moved in front of the serial reference", () => {
    // GS1 Tag Data Standard's own example: (00)106141411234567897 with a seven-digit company prefix.
    expect(ssccUrn("106141411234567897", 7)).toBe("urn:epc:id:sscc:0614141.1123456789");
    expect(() => ssccUrn("12345", 7)).toThrow(EpcUnencodable);
    expect(() => ssccUrn("106141411234567897", 13)).toThrow(EpcUnencodable);
  });

  it("puts one AggregationEvent per unit, cases before their pallet, ahead of the shipping event (EDA)", () => {
    const xml = buildEpcis12Xml(aggregated(), EVENT_ID, "6291100000005").body;
    const caseAt = xml.indexOf(`<parentID>${ssccUrn(CASE, 7)}</parentID>`);
    const palletAt = xml.indexOf(`<parentID>${ssccUrn(PALLET, 7)}</parentID>`);
    const shipAt = xml.indexOf("<ObjectEvent>");
    expect(caseAt).toBeGreaterThan(0);
    expect(caseAt).toBeLessThan(palletAt);
    expect(palletAt).toBeLessThan(shipAt);
    expect(xml.match(/<AggregationEvent>/g)).toHaveLength(2);
    // The pallet holds the case and its own loose pack; the case holds its pack.
    expect(xml).toContain(
      `<childEPCs><epc>${ssccUrn(CASE, 7)}</epc><epc>${sgtinUrn("06291100012343", 7, "A/B&<1>").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</epc></childEPCs>`,
    );
    expect(xml).toContain(
      "<action>ADD</action><bizStep>urn:epcglobal:cbv:bizstep:packing</bizStep>",
    );
    // The shipping event still lists every pack, so a receiver reading no aggregation sees the same packs.
    expect(xml.slice(shipAt)).toContain(sgtinUrn("06291100012343", 7, "SN0001"));
  });

  it("carries the same aggregation in the EPCIS 2.0 document (Tatmeen) and none in RSD's", () => {
    const doc = JSON.parse(buildEpcis20JsonLd(aggregated(), EVENT_ID, "6291100000005").body) as {
      epcisBody: { eventList: Array<Record<string, unknown>> };
    };
    expect(doc.epcisBody.eventList.map((e) => e["type"])).toEqual([
      "AggregationEvent",
      "AggregationEvent",
      "ObjectEvent",
    ]);
    expect(doc.epcisBody.eventList[1]?.["childEPCs"]).toEqual([
      ssccUrn(CASE, 7),
      sgtinUrn("06291100012343", 7, "A/B&<1>"),
    ]);
    const ids = new Set(doc.epcisBody.eventList.map((e) => e["eventID"]));
    expect(ids.size).toBe(3);
    // Deterministic: the same event yields the same ids, so a resend is the same document.
    expect(buildEpcis20JsonLd(aggregated(), EVENT_ID, "6291100000005").body).toBe(
      buildEpcis20JsonLd(aggregated(), EVENT_ID, "6291100000005").body,
    );
    expect(buildRsdOperation(aggregated(), EVENT_ID, "6291100000005").body).not.toContain("sscc");
  });

  it("refuses an aggregation naming a pack the dispatch does not ship, or a unit with no company prefix", () => {
    const stray = dispatchEvent({
      aggregations: [
        {
          sscc: CASE,
          companyPrefixLength: 7,
          level: "case",
          parentSscc: null,
          packKeys: ["06291100012343|NOPE"],
          childSsccs: [],
        },
      ],
    });
    expect(() => buildEpcis12Xml(stray, EVENT_ID, "6291100000005")).toThrow(EpcUnencodable);
    const noPrefix = dispatchEvent({
      aggregations: [
        {
          sscc: CASE,
          companyPrefixLength: null,
          level: "case",
          parentSscc: null,
          packKeys: [],
          childSsccs: [],
        },
      ],
    });
    expect(() => buildEpcis20JsonLd(noPrefix, EVENT_ID, "6291100000005")).toThrow(EpcUnencodable);
  });
});

describe("closing, reopening and receiving units (ADR-0555)", () => {
  const PALLET = "062911000000000108";
  const CASE = "062911000000000207";
  const closing = (kind: "aggregate" | "disaggregate"): SupplyChainEvent =>
    dispatchEvent({
      kind,
      dedupeKey: `${kind}:LogisticUnit:lu_1:2026-12-17T09:30:00.000Z`,
      sourceEntity: "LogisticUnit",
      sourceId: "lu_1",
      reference: PALLET,
      partner: null,
      packs: [
        {
          gtin: "06291100012343",
          companyPrefixLength: 7,
          serial: "SN0001",
          lotNumber: "L1",
          expiresOn: "2028-01-31",
        },
      ],
      // A pallet closed over a case closed earlier: the case is named, with its prefix, and not reported.
      aggregations: [
        {
          sscc: PALLET,
          companyPrefixLength: 7,
          level: "pallet",
          parentSscc: null,
          packKeys: ["06291100012343|SN0001"],
          childSsccs: [CASE],
          childUnits: [{ sscc: CASE, companyPrefixLength: 7 }],
        },
      ],
    });

  it("writes a closing as one ADD packing AggregationEvent and nothing else (EDA)", () => {
    const xml = buildEpcis12Xml(closing("aggregate"), EVENT_ID, "6291100000005").body;
    expect(xml.match(/<AggregationEvent>/g)).toHaveLength(1);
    expect(xml).not.toContain("<ObjectEvent>");
    expect(xml).toContain(`<parentID>${ssccUrn(PALLET, 7)}</parentID>`);
    expect(xml).toContain(
      `<childEPCs><epc>${ssccUrn(CASE, 7)}</epc><epc>${sgtinUrn("06291100012343", 7, "SN0001")}</epc></childEPCs>`,
    );
    expect(xml).toContain(
      "<action>ADD</action><bizStep>urn:epcglobal:cbv:bizstep:packing</bizStep><disposition>urn:epcglobal:cbv:disp:in_progress</disposition>",
    );
    expect(xml.trimEnd().endsWith("</epcis:EPCISDocument>")).toBe(true);
  });

  it("writes a reopening as DELETE unpacking (Tatmeen), with what the unit held", () => {
    const doc = JSON.parse(
      buildEpcis20JsonLd(closing("disaggregate"), EVENT_ID, "6291100000005").body,
    ) as { epcisBody: { eventList: Array<Record<string, unknown>> } };
    expect(doc.epcisBody.eventList).toHaveLength(1);
    expect(doc.epcisBody.eventList[0]).toMatchObject({
      type: "AggregationEvent",
      action: "DELETE",
      bizStep: "unpacking",
      parentID: ssccUrn(PALLET, 7),
    });
    expect(doc.epcisBody.eventList[0]?.["childEPCs"]).toEqual([
      ssccUrn(CASE, 7),
      sgtinUrn("06291100012343", 7, "SN0001"),
    ]);
  });

  it("observes a received unit's packing ahead of the receiving event, rather than claiming it", () => {
    const receive = dispatchEvent({
      kind: "receive",
      partner: { gln: "6291100000029", companyPrefixLength: 7 },
      aggregations: [
        {
          sscc: CASE,
          companyPrefixLength: 7,
          level: "case",
          parentSscc: PALLET,
          packKeys: ["06291100012343|SN0001"],
          childSsccs: [],
        },
        {
          sscc: PALLET,
          companyPrefixLength: 7,
          level: "pallet",
          parentSscc: null,
          packKeys: ["06291100012343|A/B&<1>"],
          childSsccs: [CASE],
        },
      ],
    });
    const xml = buildEpcis12Xml(receive, EVENT_ID, "6291100000005").body;
    // Two units observed on one line each; the receiving ObjectEvent writes its action on a line of its own.
    expect(
      xml.match(
        /<action>OBSERVE<\/action><bizStep>urn:epcglobal:cbv:bizstep:receiving<\/bizStep>/g,
      ),
    ).toHaveLength(2);
    expect(xml).not.toContain("<action>ADD</action>");
    expect(xml.indexOf("</AggregationEvent>")).toBeLessThan(xml.indexOf("<ObjectEvent>"));
    const doc = JSON.parse(buildEpcis20JsonLd(receive, EVENT_ID, "6291100000005").body) as {
      epcisBody: { eventList: Array<Record<string, unknown>> };
    };
    expect(doc.epcisBody.eventList.map((e) => [e["type"], e["action"]])).toEqual([
      ["AggregationEvent", "OBSERVE"],
      ["AggregationEvent", "OBSERVE"],
      ["ObjectEvent", "OBSERVE"],
    ]);
  });

  it("gives RSD no packing service, and refuses a unit event with no unit or a return carrying units", () => {
    expect(RSD_SERVICE_FOR_KIND.aggregate).toBeNull();
    expect(() => buildRsdOperation(closing("aggregate"), EVENT_ID, "6291100000005")).toThrow(
      EpcUnencodable,
    );
    expect(() =>
      buildEpcis12Xml({ ...closing("aggregate"), aggregations: [] }, EVENT_ID, "6291100000005"),
    ).toThrow(EpcUnencodable);
    const returned = dispatchEvent({
      kind: "return_receive",
      aggregations: closing("aggregate").aggregations ?? [],
    });
    expect(() => buildEpcis20JsonLd(returned, EVENT_ID, "6291100000005")).toThrow(EpcUnencodable);
  });
});

import type { SupplyChainEvent } from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import {
  buildEpcis12Xml,
  buildEpcis20JsonLd,
  buildRsdOperation,
  CBV_FOR_KIND,
  EpcUnencodable,
  epcEscape,
  PAYLOAD_FOR_AUTHORITY,
  RSD_SERVICE_FOR_KIND,
  sglnUrn,
  sgtinUrn,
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
      { gtin: "06291100012343", companyPrefixLength: 7, serial: "SN0001", lotNumber: "L1", expiresOn: "2028-01-31" },
      { gtin: "06291100012343", companyPrefixLength: 7, serial: "A/B&<1>", lotNumber: "L1", expiresOn: "2028-01-31" },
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
    expect(Object.keys(PAYLOAD_FOR_AUTHORITY).sort()).toEqual([...TRACK_TRACE_AUTHORITIES].sort());
  });

  it("decommissions with DELETE and only a dispatch or a return-dispatch transfers ownership", () => {
    expect(CBV_FOR_KIND.decommission.action).toBe("DELETE");
    expect(Object.entries(CBV_FOR_KIND).filter(([, v]) => v.transfer).map(([k]) => k).sort()).toEqual(["dispatch", "return_dispatch"]);
  });
});

describe("EPCIS 1.2 XML (EDA)", () => {
  it("carries the SBDH the EDA publishes and a shipping event with owning-party lists", () => {
    const { body, contentType } = buildEpcis12Xml(dispatchEvent(), EVENT_ID, "6291100000098");
    expect(contentType).toBe("application/xml");
    expect(body).toContain('xmlns:epcis="urn:epcglobal:epcis:xsd:1"');
    expect(body).toContain("<sbdh:HeaderVersion>1.3</sbdh:HeaderVersion>");
    expect(body).toContain('<sbdh:Identifier Authority="GS1">6291100000098</sbdh:Identifier>');
    expect(body).toContain("<sbdh:InstanceIdentifier>0123456789abcdef0123456789abcdef</sbdh:InstanceIdentifier>");
    expect(body).toContain("<bizStep>urn:epcglobal:cbv:bizstep:shipping</bizStep>");
    expect(body).toContain("<disposition>urn:epcglobal:cbv:disp:in_transit</disposition>");
    expect(body).toContain('<source type="urn:epcglobal:cbv:sdt:owning_party">urn:epc:id:sgln:6291100.00000.0</source>');
    expect(body).toContain('<destination type="urn:epcglobal:cbv:sdt:owning_party">urn:epc:id:sgln:6291100.00001.0</destination>');
    expect(body).toContain("<epc>urn:epc:id:sgtin:6291100.001234.A%2FB%26%3C1%3E</epc>");
    expect(body).not.toContain("A/B&<1>");
  });

  it("writes a receipt without source and destination, active", () => {
    const { body } = buildEpcis12Xml(dispatchEvent({ kind: "receive", partner: null }), EVENT_ID, "6291100000098");
    expect(body).toContain("bizstep:receiving");
    expect(body).toContain("disp:active");
    expect(body).not.toContain("sourceList");
  });

  it("names a decommission's disposition by its reason", () => {
    const { body } = buildEpcis12Xml(dispatchEvent({ kind: "decommission", partner: null, decommissionReason: "recalled" }), EVENT_ID, "6291100000098");
    expect(body).toContain("<action>DELETE</action>");
    expect(body).toContain("disp:recalled");
  });

  it("refuses an event whose location, partner or company prefix is not on record", () => {
    expect(() => buildEpcis12Xml(dispatchEvent({ location: null }), EVENT_ID, "6291100000098")).toThrow(EpcUnencodable);
    expect(() => buildEpcis12Xml(dispatchEvent({ partner: null }), EVENT_ID, "6291100000098")).toThrow(/TrackTraceParty/);
    const noPrefix = dispatchEvent({ packs: [{ gtin: "06291100012343", companyPrefixLength: null, serial: "x", lotNumber: "L", expiresOn: null }] });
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
      epcisBody: { eventList: { type: string; action: string; bizStep: string; epcList: string[]; eventID: string; destinationList: unknown[] }[] };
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
    const { body } = buildRsdOperation(dispatchEvent({ location: { gln: "6291100000005", companyPrefixLength: 7, market: "SA" } }), EVENT_ID, "6291100000098");
    expect(body.startsWith("<DispatchServiceRequest")).toBe(true);
    expect(body).toContain("<TOGLN>6291100000012</TOGLN>");
    expect(body).toContain("<GTIN>06291100012343</GTIN><SN>SN0001</SN><BN>L1</BN><XD>2028-01-31</XD>");
    expect(body).toContain("<SN>A/B&amp;&lt;1&gt;</SN>");
  });

  it("deactivates with the reason", () => {
    const { body } = buildRsdOperation(dispatchEvent({ kind: "decommission", partner: null, decommissionReason: "destroyed" }), EVENT_ID, "6291100000098");
    expect(body).toContain("<DEACTIVATIONREASON>destroyed</DEACTIVATIONREASON>");
    expect(body).not.toContain("TOGLN");
  });
});

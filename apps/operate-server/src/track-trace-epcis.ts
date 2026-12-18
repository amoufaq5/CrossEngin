import type { SupplyChainEvent, SupplyChainPack } from "@crossengin/operate-runtime";

import type { TrackTraceAuthority, TrackTraceEventKind } from "./track-trace-model.js";

/**
 * The messages a distributor's supply-chain events become (ADR-0543), built once, when the event is
 * queued, and stored as the payload a retry resends. Pure: no clock, no I/O, no credential — the
 * transport adds the credentials and any SOAP wrapper at send time, so nothing secret is stored with
 * a payload.
 *
 * Three shapes, one per scheme, because the schemes do not share one:
 *
 * - **Egypt (EDA)** — EPCIS **1.2 XML** with a Standard Business Document Header, per the EDA's
 *   published *XML Commissioning, Packing, and Shipping in Masar B2B EPCIS Events*
 *   (EDREX:NP.CIP.011/2026): SGTIN EPCs, SGLN read points, an SBDH whose 32–40 character
 *   `InstanceIdentifier` is the idempotency key, `shipping` with `owning_party` source and destination
 *   lists, `receiving` with `active`. The B2B gateway takes it SOAP-1.2-wrapped; the transport wraps.
 * - **UAE (Tatmeen)** — Tatmeen's message specification is not public. Vendors integrating with it
 *   describe EPCIS events over an API with an API key and a user and password, so the reference
 *   payload is **EPCIS 2.0 JSON-LD**, the GS1 standard's current serialisation, for the EPCIS 2.0
 *   REST capture interface. Unverified against Tatmeen.
 * - **Saudi Arabia (RSD)** — SFDA's Drug Track and Trace System is SOAP 1.2 web services
 *   authenticated by username and password, one service per act (Accept, Dispatch, Return,
 *   Deactivation), GTIN + SN (+ BN + XD) based, per the published integration guide (DTTS v2.1). The
 *   WSDLs are issued only to registered stakeholders, so the element names here are a **reference
 *   shape**, unverified against RSD.
 */

// ── GS1 EPC URNs (Tag Data Standard) ───────────────────────────────────────────────────────────

/**
 * The characters GS1 AI 21 admits that an EPC pure-identity URI must percent-encode (TDS, "URI form
 * of GS1 element strings"): `"` `%` `&` `/` `<` `>` `?`.
 */
const EPC_ESCAPES: Readonly<Record<string, string>> = Object.freeze({
  '"': "%22",
  "%": "%25",
  "&": "%26",
  "/": "%2F",
  "<": "%3C",
  ">": "%3E",
  "?": "%3F",
});

export function epcEscape(value: string): string {
  return value.replace(/["%&/<>?]/g, (c) => EPC_ESCAPES[c] ?? c);
}

export class EpcUnencodable extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "EpcUnencodable";
  }
}

/**
 * `urn:epc:id:sgtin:<company prefix>.<indicator><item reference>.<serial>`: the GTIN-14's first digit
 * (the indicator) moves in front of the item reference and its check digit is dropped. The split
 * needs the company prefix's length, which the GTIN does not carry.
 */
export function sgtinUrn(gtin14: string, companyPrefixLength: number, serial: string): string {
  if (!/^\d{14}$/.test(gtin14)) throw new EpcUnencodable("a GTIN-14 is 14 digits");
  if (!Number.isInteger(companyPrefixLength) || companyPrefixLength < 6 || companyPrefixLength > 12) {
    throw new EpcUnencodable("a GS1 company prefix is 6 to 12 digits");
  }
  const indicator = gtin14.slice(0, 1);
  const prefix = gtin14.slice(1, 1 + companyPrefixLength);
  const itemRef = gtin14.slice(1 + companyPrefixLength, 13);
  return `urn:epc:id:sgtin:${prefix}.${indicator}${itemRef}.${epcEscape(serial)}`;
}

/** `urn:epc:id:sgln:<company prefix>.<location reference>.0` for a 13-digit GLN with no extension. */
export function sglnUrn(gln13: string, companyPrefixLength: number): string {
  if (!/^\d{13}$/.test(gln13)) throw new EpcUnencodable("a GLN is 13 digits");
  if (!Number.isInteger(companyPrefixLength) || companyPrefixLength < 6 || companyPrefixLength > 12) {
    throw new EpcUnencodable("a GS1 company prefix is 6 to 12 digits");
  }
  return `urn:epc:id:sgln:${gln13.slice(0, companyPrefixLength)}.${gln13.slice(companyPrefixLength, 12)}.0`;
}

// ── The event, in CBV terms ──────────────────────────────────────────────────────────────────────

interface CbvShape {
  readonly action: "OBSERVE" | "DELETE";
  readonly bizStep: string;
  readonly disposition: string;
  /** Whether the event carries `owning_party` source and destination (an ownership transfer). */
  readonly transfer: boolean;
}

/** A total map, so a sixth event kind is a compile error until it says how it is written. */
export const CBV_FOR_KIND: Readonly<Record<TrackTraceEventKind, CbvShape>> = Object.freeze({
  receive: { action: "OBSERVE", bizStep: "receiving", disposition: "active", transfer: false },
  dispatch: { action: "OBSERVE", bizStep: "shipping", disposition: "in_transit", transfer: true },
  // A customer return comes back into quarantine, not into saleable stock.
  return_receive: { action: "OBSERVE", bizStep: "receiving", disposition: "non_sellable_other", transfer: false },
  return_dispatch: { action: "OBSERVE", bizStep: "returning", disposition: "returned", transfer: true },
  decommission: { action: "DELETE", bizStep: "decommissioning", disposition: "inactive", transfer: false },
});

/** A decommission's disposition by its reason, in CBV's own words. */
const DECOMMISSION_DISPOSITION: Readonly<Record<string, string>> = Object.freeze({
  destroyed: "destroyed",
  recalled: "recalled",
  sample: "dispensed",
  issued: "inactive",
  returned_to_supplier: "returned",
});

export interface EpcisMessage {
  readonly body: string;
  readonly contentType: string;
}

/** The inputs every builder shares, resolved once. */
interface Resolved {
  readonly eventId: string;
  readonly instanceId: string;
  readonly createdAt: string;
  readonly eventTime: string;
  readonly cbv: CbvShape;
  readonly disposition: string;
  readonly epcs: readonly string[];
  readonly readPoint: string;
  readonly self: string;
  readonly partnerGln: string | null;
  readonly partner: string | null;
  readonly senderGln: string;
}

function resolve(event: SupplyChainEvent, eventId: string, senderGln: string): Resolved {
  const loc = event.location;
  if (loc === null) throw new EpcUnencodable("the event's location has no GLN on record (TrackTraceLocation)");
  const cbv = CBV_FOR_KIND[event.kind];
  const partner = event.partner;
  if (cbv.transfer && partner === null) throw new EpcUnencodable("a dispatch names the partner's GLN (TrackTraceParty)");
  const epcs = event.packs.map((p: SupplyChainPack) => {
    if (p.companyPrefixLength === null) throw new EpcUnencodable("the product's GS1 company-prefix length is not on record");
    return sgtinUrn(p.gtin, p.companyPrefixLength, p.serial);
  });
  return {
    eventId,
    instanceId: eventId.replace(/^tte_/, ""),
    createdAt: event.occurredAt,
    eventTime: event.occurredAt,
    cbv,
    disposition: event.kind === "decommission" ? (DECOMMISSION_DISPOSITION[event.decommissionReason ?? ""] ?? cbv.disposition) : cbv.disposition,
    epcs,
    readPoint: sglnUrn(loc.gln, loc.companyPrefixLength),
    self: loc.gln,
    partnerGln: partner?.gln ?? null,
    partner: partner === null ? null : sglnUrn(partner.gln, partner.companyPrefixLength),
    senderGln,
  };
}

function xml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** The bare EPCIS 1.2 document with its SBDH, as the EDA publishes it. */
export function buildEpcis12Xml(event: SupplyChainEvent, eventId: string, senderGln: string): EpcisMessage {
  const r = resolve(event, eventId, senderGln);
  const receiver = r.partnerGln ?? r.senderGln;
  const lines: string[] = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push(
    `<epcis:EPCISDocument schemaVersion="1.2" creationDate="${xml(r.createdAt)}"` +
      ' xmlns:sbdh="http://www.unece.org/cefact/namespaces/StandardBusinessDocumentHeader"' +
      ' xmlns:epcis="urn:epcglobal:epcis:xsd:1" xmlns:cbvmda="urn:epcglobal:cbv:mda">',
  );
  lines.push("<EPCISHeader><sbdh:StandardBusinessDocumentHeader><sbdh:HeaderVersion>1.3</sbdh:HeaderVersion>");
  lines.push(`<sbdh:Sender><sbdh:Identifier Authority="GS1">${xml(r.senderGln)}</sbdh:Identifier></sbdh:Sender>`);
  lines.push(`<sbdh:Receiver><sbdh:Identifier Authority="GS1">${xml(receiver)}</sbdh:Identifier></sbdh:Receiver>`);
  lines.push(
    "<sbdh:DocumentIdentification><sbdh:Standard>EPCGlobal</sbdh:Standard><sbdh:TypeVersion>1.0</sbdh:TypeVersion>" +
      `<sbdh:InstanceIdentifier>${xml(r.instanceId)}</sbdh:InstanceIdentifier><sbdh:Type>Events</sbdh:Type>` +
      `<sbdh:CreationDateAndTime>${xml(r.createdAt)}</sbdh:CreationDateAndTime></sbdh:DocumentIdentification>`,
  );
  lines.push("</sbdh:StandardBusinessDocumentHeader></EPCISHeader>");
  lines.push("<EPCISBody><EventList><ObjectEvent>");
  lines.push(`<eventTime>${xml(r.eventTime)}</eventTime><eventTimeZoneOffset>+00:00</eventTimeZoneOffset>`);
  lines.push(`<epcList>${r.epcs.map((e) => `<epc>${xml(e)}</epc>`).join("")}</epcList>`);
  lines.push(`<action>${r.cbv.action}</action>`);
  lines.push(`<bizStep>urn:epcglobal:cbv:bizstep:${r.cbv.bizStep}</bizStep>`);
  lines.push(`<disposition>urn:epcglobal:cbv:disp:${r.disposition}</disposition>`);
  lines.push(`<readPoint><id>${xml(r.readPoint)}</id></readPoint><bizLocation><id>${xml(r.readPoint)}</id></bizLocation>`);
  if (event.reference !== null) {
    lines.push(`<bizTransactionList><bizTransaction type="urn:epcglobal:cbv:btt:desadv">${xml(event.reference)}</bizTransaction></bizTransactionList>`);
  }
  if (r.cbv.transfer && r.partner !== null) {
    lines.push(
      "<extension>" +
        `<sourceList><source type="urn:epcglobal:cbv:sdt:owning_party">${xml(r.readPoint)}</source></sourceList>` +
        `<destinationList><destination type="urn:epcglobal:cbv:sdt:owning_party">${xml(r.partner)}</destination></destinationList>` +
        "</extension>",
    );
  }
  lines.push("</ObjectEvent></EventList></EPCISBody></epcis:EPCISDocument>");
  return { body: lines.join("\n"), contentType: "application/xml" };
}

/** The same event as an EPCIS 2.0 JSON-LD document (GS1 EPCIS 2.0.0). */
export function buildEpcis20JsonLd(event: SupplyChainEvent, eventId: string, senderGln: string): EpcisMessage {
  const r = resolve(event, eventId, senderGln);
  const objectEvent: Record<string, unknown> = {
    type: "ObjectEvent",
    eventID: `urn:uuid:${uuidFromHex(r.instanceId)}`,
    eventTime: r.eventTime,
    eventTimeZoneOffset: "+00:00",
    epcList: r.epcs,
    action: r.cbv.action,
    bizStep: r.cbv.bizStep,
    disposition: r.disposition,
    readPoint: { id: r.readPoint },
    bizLocation: { id: r.readPoint },
    ...(event.reference !== null ? { bizTransactionList: [{ type: "desadv", bizTransaction: `urn:epcglobal:cbv:bt:${r.self}:${encodeURIComponent(event.reference)}` }] } : {}),
    ...(r.cbv.transfer && r.partner !== null
      ? {
          sourceList: [{ type: "owning_party", source: r.readPoint }],
          destinationList: [{ type: "owning_party", destination: r.partner }],
        }
      : {}),
  };
  const doc = {
    "@context": ["https://ref.gs1.org/standards/epcis/2.0.0/epcis-context.jsonld"],
    type: "EPCISDocument",
    schemaVersion: "2.0",
    creationDate: r.createdAt,
    epcisHeader: { sender: r.senderGln, receiver: r.partnerGln ?? r.senderGln, instanceIdentifier: r.instanceId },
    epcisBody: { eventList: [objectEvent] },
  };
  return { body: JSON.stringify(doc), contentType: "application/ld+json" };
}

function uuidFromHex(hex32: string): string {
  const h = hex32.padEnd(32, "0").slice(0, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** RSD's service for each event kind, by the integration guide's names. */
export const RSD_SERVICE_FOR_KIND: Readonly<Record<TrackTraceEventKind, string>> = Object.freeze({
  receive: "AcceptService",
  return_receive: "AcceptService",
  dispatch: "DispatchService",
  return_dispatch: "ReturnService",
  decommission: "DeactivationService",
});

/**
 * The RSD operation's body (no envelope, no credential): one element per service, a product list of
 * GTIN, SN, BN and XD, and the counterparty's GLN where the act has one. A **reference shape** —
 * the element names follow the guide's vocabulary (GTIN, SN, BN, XD, GLN) and are not taken from the
 * WSDL, which SFDA issues only to registered stakeholders.
 */
export function buildRsdOperation(event: SupplyChainEvent, eventId: string, senderGln: string): EpcisMessage {
  const r = resolve(event, eventId, senderGln);
  const service = RSD_SERVICE_FOR_KIND[event.kind];
  const lines: string[] = [];
  lines.push(`<${service}Request xmlns="urn:crossengin:reference:sfda-dtts" requestId="${xml(r.instanceId)}">`);
  lines.push(`<FROMGLN>${xml(r.self)}</FROMGLN>`);
  if (r.partnerGln !== null && (event.kind === "dispatch" || event.kind === "return_dispatch")) lines.push(`<TOGLN>${xml(r.partnerGln)}</TOGLN>`);
  if (event.kind === "decommission") lines.push(`<DEACTIVATIONREASON>${xml(event.decommissionReason ?? "other")}</DEACTIVATIONREASON>`);
  if (event.reference !== null) lines.push(`<DOCUMENTNUMBER>${xml(event.reference)}</DOCUMENTNUMBER>`);
  lines.push("<PRODUCTLIST>");
  for (const p of event.packs) {
    lines.push(
      `<PRODUCT><GTIN>${xml(p.gtin)}</GTIN><SN>${xml(p.serial)}</SN><BN>${xml(p.lotNumber)}</BN><XD>${xml(p.expiresOn ?? "")}</XD></PRODUCT>`,
    );
  }
  lines.push("</PRODUCTLIST>");
  lines.push(`</${service}Request>`);
  return { body: lines.join(""), contentType: "application/soap+xml" };
}

/** The payload builder for each authority: a total map. */
export const PAYLOAD_FOR_AUTHORITY: Readonly<Record<TrackTraceAuthority, (event: SupplyChainEvent, eventId: string, senderGln: string) => EpcisMessage>> =
  Object.freeze({
    rsd: buildRsdOperation,
    tatmeen: buildEpcis20JsonLd,
    eda: buildEpcis12Xml,
  });

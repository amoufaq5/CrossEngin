import { describe, expect, it } from "vitest";

import {
  eventKindLabel,
  logisticUnitState,
  needsAttention,
  orderLogisticUnits,
  statusSentence,
  type TrackTraceEventView,
} from "./track-trace";

const ev = (status: TrackTraceEventView["status"], requeueable = false): TrackTraceEventView => ({
  eventId: `tte_${status}`,
  authority: "eda",
  eventKind: "dispatch",
  sourceEntity: "Shipment",
  sourceId: "s1",
  occurredAt: "2026-12-17T00:00:00.000Z",
  packCount: 1,
  status,
  attempts: 1,
  nextAttemptAt: null,
  lastAttemptAt: null,
  authorityReference: null,
  messages: [],
  requeueable,
  createdAt: "2026-12-17T00:00:00.000Z",
});

describe("track-and-trace page vocabulary (ADR-0543)", () => {
  it("lists only what needs a person", () => {
    const all = [ev("pending"), ev("accepted"), ev("rejected", true), ev("dead", true)];
    expect(needsAttention(all).map((e) => e.status)).toEqual(["rejected", "dead"]);
  });

  it("says an unencodable rejection cannot simply be sent again", () => {
    expect(statusSentence(ev("rejected", true))).not.toEqual(statusSentence(ev("rejected", false)));
  });

  it("shows an unknown event kind as the server sent it", () => {
    expect(eventKindLabel("commission")).toBe("commission");
    expect(eventKindLabel("dispatch")).not.toBe("dispatch");
  });
});

describe("cases and pallets (ADR-0549)", () => {
  it("reads a unit's state from its status and its shipment", () => {
    expect(logisticUnitState({ status: "open" })).toBe("open");
    expect(logisticUnitState({ status: "open", shipment_id: "shp_1" })).toBe("loaded");
    expect(logisticUnitState({ status: "shipped", shipment_id: "shp_1" })).toBe("shipped");
    expect(logisticUnitState({ status: "open", closed: true })).toBe("closed");
    expect(logisticUnitState({ status: "open", closed: true, shipment_id: "shp_1" })).toBe(
      "loaded",
    );
  });

  it("lists loaded units first, then open, then shipped, and names a case's pallet", () => {
    const rows = orderLogisticUnits([
      { id: "p", sscc: "2", level: "pallet", status: "shipped" },
      { id: "c", sscc: "3", level: "case", status: "open", parent_unit_id: "q" },
      { id: "q", sscc: "1", level: "pallet", status: "open", shipment_id: "shp" },
      { id: "r", sscc: "0", level: "case", status: "open", closed: true, origin: "received" },
    ]);
    expect(rows.map((r) => [r.id, r.state, r.parentSscc, r.origin])).toEqual([
      ["q", "loaded", null, "packed_here"],
      ["c", "open", "1", "packed_here"],
      ["r", "closed", null, "received"],
      ["p", "shipped", null, "packed_here"],
    ]);
  });
});

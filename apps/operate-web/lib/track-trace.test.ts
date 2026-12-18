import { describe, expect, it } from "vitest";

import { eventKindLabel, needsAttention, statusSentence, type TrackTraceEventView } from "./track-trace";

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

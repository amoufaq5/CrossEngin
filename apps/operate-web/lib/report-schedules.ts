// A saved report's schedule and what its runs left (ADR-0582). The server decides who may receive a
// report, what each person's result shows and whether a stored result may still be opened; this
// module only carries the requests and parses the CSV a delivery holds so the page can show it.

import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";

export const FREQUENCIES = ["daily", "weekly", "monthly"] as const;
export type Frequency = (typeof FREQUENCIES)[number];

export interface ScheduleRule {
  readonly frequency: Frequency;
  readonly weekday?: number | null;
  readonly dayOfMonth?: number | null;
  readonly localTime: string;
  readonly timeZone: string;
}

export interface ReportSchedule {
  readonly id: string;
  readonly reportId: string;
  readonly rule: ScheduleRule;
  readonly recipients: readonly string[];
  readonly enabled: boolean;
  readonly nextRunAt: string | null;
  readonly lastRunAt: string | null;
  readonly version: number;
  readonly updatedAt: string;
  readonly schedulerRunning: boolean;
}

export interface ScheduleCandidate {
  readonly userId: string;
  readonly displayName: string | null;
  readonly email: string;
}

export type RunStatus = "running" | "delivered" | "refused" | "failed";

export interface ReportRunView {
  readonly id: string;
  readonly trigger: "schedule" | "manual";
  readonly scheduledFor: string;
  readonly status: RunStatus;
  readonly code: string | null;
  readonly detail: string | null;
  readonly recipientsDelivered: number;
  readonly recipientsSkipped: number;
  readonly startedAt: string;
  readonly finishedAt: string | null;
}

export type DeliveryStatus = "delivered" | "too_large" | "skipped";

export interface DeliveryView {
  readonly id: string;
  readonly runId: string;
  readonly reportId: string;
  readonly status: DeliveryStatus;
  readonly skipReason: string | null;
  readonly rowsTotal: number | null;
  readonly truncated: boolean;
  readonly columnsShown: readonly string[];
  readonly columnsWithheld: readonly string[];
  readonly locale: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface OpenedDelivery {
  readonly delivery: DeliveryView;
  readonly report: { readonly id: string; readonly name: string; readonly entity: string };
  readonly csv: string | null;
}

export type RunNowOutcome = {
  readonly kind: "ran";
  readonly runId: string;
  readonly status: "delivered" | "refused" | "failed";
  readonly code: string | null;
  readonly delivered: number;
  readonly skipped: number;
};

const BASE = "/api/v1/report-builder";

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      accept: "application/json",
      ...(init?.body !== undefined ? { "content-type": "application/json" } : {}),
    },
  });
  if (!res.ok) {
    handleUnauthorized(res);
    let text: string;
    try {
      text = await res.text();
    } catch {
      text = res.statusText;
    }
    throw new ApiError(res.status, text);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

const reportPath = (id: string): string => `/reports/${encodeURIComponent(id)}`;

/** The report's schedule, or null when it has none. */
export async function getSchedule(reportId: string): Promise<ReportSchedule | null> {
  try {
    return await call<ReportSchedule>(`${reportPath(reportId)}/schedule`);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404 && e.code === "report_schedule_not_found")
      return null;
    throw e;
  }
}

export function saveSchedule(
  reportId: string,
  input: {
    readonly rule: ScheduleRule;
    readonly recipients: readonly string[];
    readonly enabled: boolean;
    readonly expectedVersion?: number;
  },
): Promise<ReportSchedule> {
  return call<ReportSchedule>(`${reportPath(reportId)}/schedule`, {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export function deleteSchedule(reportId: string): Promise<void> {
  return call<void>(`${reportPath(reportId)}/schedule`, { method: "DELETE" });
}

export function runScheduleNow(reportId: string): Promise<RunNowOutcome> {
  return call<RunNowOutcome>(`${reportPath(reportId)}/schedule/run`, { method: "POST" });
}

export async function scheduleCandidates(
  reportId: string,
): Promise<{ readonly data: readonly ScheduleCandidate[]; readonly truncated: boolean }> {
  return call(`${reportPath(reportId)}/schedule/candidates`);
}

export function runHistory(reportId: string): Promise<{
  readonly runs: readonly ReportRunView[];
  readonly deliveries: readonly DeliveryView[];
  readonly isOwner: boolean;
}> {
  return call(`${reportPath(reportId)}/runs`);
}

export function openDelivery(deliveryId: string): Promise<OpenedDelivery> {
  return call<OpenedDelivery>(`/deliveries/${encodeURIComponent(deliveryId)}`);
}

export function deliveryCsvHref(deliveryId: string): string {
  return `${BASE}/deliveries/${encodeURIComponent(deliveryId)}/csv`;
}

/** The browser's own time zone, the default a new schedule is written in. */
export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/**
 * Parses the CSV a delivery holds (RFC 4180: quoted cells, doubled quotes, CRLF rows) into rows of
 * cells. The server escapes a formula-leading cell with a leading quote mark, which is kept as text.
 */
export function parseCsv(text: string): readonly (readonly string[])[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell);
      cell = "";
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  if (row.some((c) => c.length > 0)) rows.push(row);
  return rows;
}

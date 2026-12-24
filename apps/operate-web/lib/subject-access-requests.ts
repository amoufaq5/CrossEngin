// The Subject access page's contract with `/v1/meta/subject-access/requests` (ADR-0595). Every request
// goes through this app's /api proxy. The deadline, its standing, who may verify and every refusal are
// the server's answers; this file holds only the response shapes.

import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";

export type SubjectAccessRight = "access" | "portability";

export interface SubjectAccessRequestView {
  readonly id: string;
  readonly right: SubjectAccessRight | null;
  readonly legalBasis: string;
  readonly status: string;
  readonly subject: { readonly entity: string; readonly field: string } | null;
  readonly submittedAt: string;
  readonly submittedBy: string | null;
  readonly verifiedAt: string | null;
  readonly verifiedBy: string | null;
  readonly completedAt: string | null;
  readonly completedBy: string | null;
  readonly rejectedAt: string | null;
  readonly rejectedBy: string | null;
  readonly rejectedReason: string | null;
  readonly exportSha256: string | null;
  readonly notes: string | null;
  readonly deadline: {
    readonly at: string;
    readonly standing: string;
    readonly breached: boolean;
    readonly canStillBeMet: boolean;
    readonly msPastDeadline: number | null;
    readonly extendedAt: string | null;
    readonly extendedBy: string | null;
    readonly extensionReason: string | null;
    readonly extendable: boolean;
  };
}

export interface SubjectAccessRequestList {
  readonly data: readonly SubjectAccessRequestView[];
  readonly unreadable: number;
  readonly limit: number;
  readonly warningDays: number;
  readonly identifiers: readonly { readonly entity: string; readonly field: string; readonly kind: string }[];
}

export interface FulfilledRequest {
  readonly request: SubjectAccessRequestView;
  readonly exportSha256: string;
  readonly export: unknown;
}

const BASE = "/api/v1/meta/subject-access/requests";

async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? { accept: "application/json" } : { "content-type": "application/json", accept: "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) {
    handleUnauthorized(res);
    throw new ApiError(res.status, await res.text().catch(() => ""));
  }
  return (await res.json()) as T;
}

export function listSubjectAccessRequests(status: string): Promise<SubjectAccessRequestList> {
  const q = status === "" ? "" : `?status=${encodeURIComponent(status)}`;
  return call("GET", `${BASE}${q}`);
}

export function submitSubjectAccessRequest(body: {
  readonly right: SubjectAccessRight;
  readonly entity: string;
  readonly field: string;
  readonly value: string;
  readonly notes?: string;
}): Promise<{ readonly request: SubjectAccessRequestView }> {
  return call("POST", BASE, body);
}

export function verifySubjectAccessRequest(id: string): Promise<{ readonly request: SubjectAccessRequestView }> {
  return call("POST", `${BASE}/${encodeURIComponent(id)}/verify`, {});
}

export function fulfilSubjectAccessRequest(id: string, value: string): Promise<FulfilledRequest> {
  return call("POST", `${BASE}/${encodeURIComponent(id)}/fulfil`, { value });
}

export function rejectSubjectAccessRequest(
  id: string,
  reason: string,
): Promise<{ readonly request: SubjectAccessRequestView; readonly answeredLate: boolean }> {
  return call("POST", `${BASE}/${encodeURIComponent(id)}/reject`, { reason });
}

export function extendSubjectAccessRequest(
  id: string,
  months: number,
  reason: string,
): Promise<{ readonly request: SubjectAccessRequestView }> {
  return call("POST", `${BASE}/${encodeURIComponent(id)}/extend`, { months, reason });
}

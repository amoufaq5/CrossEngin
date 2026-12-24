"use client";

import { useEffect, useState, type ReactElement } from "react";

import { describeStatus, getOwnIndustryPack, type AssignmentView } from "@/lib/industry-packs";
import { tr } from "@/lib/i18n";

/**
 * The company's own industry pack on its settings page (ADR-0523). Read-only: a company is told what
 * it has and does not choose it here — billing or a platform operator does. Renders nothing when the
 * deployment does not assign packs or the viewer may not read settings, since either is not a fact
 * about this company's pack.
 */
export function OwnIndustryPack(): ReactElement | null {
  const [view, setView] = useState<AssignmentView | null>(null);

  useEffect(() => {
    let live = true;
    getOwnIndustryPack()
      .then((v) => {
        if (live) setView(v);
      })
      .catch(() => {
        if (live) setView(null);
      });
    return () => {
      live = false;
    };
  }, []);

  if (view === null) return null;
  return (
    <p className="mt-2 rounded-lg border border-line bg-white px-3 py-2 text-sm text-ink">
      <span className="font-medium">{tr("ownIndustryPack.industryPack")}</span>{" "}
      {describeStatus(view)}
    </p>
  );
}

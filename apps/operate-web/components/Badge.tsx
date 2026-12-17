import { badgeTone } from "@/lib/format";
import { codeLabel } from "@/lib/i18n";

/**
 * A status chip. `value` is the code (it decides the colour); `label` is what is shown, and when a
 * caller has none — a platform status rather than a record's own field — the code's catalog label.
 */
export function Badge({ value, label }: { value: string; label?: string }) {
  return (
    <span
      className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${badgeTone(value)}`}
    >
      {label ?? codeLabel(value)}
    </span>
  );
}

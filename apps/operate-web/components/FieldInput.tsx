"use client";

import { enumLabel } from "@/lib/schema";
import { tr } from "@/lib/i18n";
import { FileField } from "@/components/FileField";
import { ReferencePicker } from "@/components/ReferencePicker";
import type { UiFieldSchema, UiSchema } from "@/lib/schema";

const INPUT_BASE =
  "w-full rounded-lg border px-3 py-2 text-sm outline-none transition disabled:bg-surface-soft disabled:text-ink-faint";

/** The smallest increment a field of this scale can hold: scale 2 -> "0.01", scale 0 -> "1". */
function stepForScale(scale: number): string {
  return scale <= 0 ? "1" : `0.${"0".repeat(scale - 1)}1`;
}

export function FieldInput({
  field,
  value,
  onChange,
  disabled,
  invalid,
  describedById,
  schema,
  entityName,
}: {
  field: UiFieldSchema;
  value: string | boolean;
  onChange: (v: string | boolean) => void;
  disabled?: boolean;
  invalid?: boolean;
  /** id of the element describing this field's error, for aria-describedby when invalid. */
  describedById?: string;
  schema?: UiSchema | null;
  /** The entity the record belongs to; a `file` field uploads for this entity and field. */
  entityName?: string;
}) {
  const ro = disabled === true || field.readOnly === true;
  const INPUT_CLASS = `${INPUT_BASE} ${invalid === true ? "border-red-400 focus:border-red-500" : "border-line focus:border-brand"}`;
  // Screen-reader hooks applied to the standard inputs (text/select/textarea).
  const a11y = {
    "aria-invalid": invalid === true ? true : undefined,
    "aria-describedby": invalid === true ? describedById : undefined,
  } as const;

  if (field.input === "reference" && field.referenceTarget && schema !== undefined) {
    return (
      <ReferencePicker
        target={field.referenceTarget}
        value={String(value ?? "")}
        onChange={onChange}
        disabled={ro}
        required={field.required}
        schema={schema}
      />
    );
  }

  if (field.input === "file" && entityName !== undefined) {
    return (
      <FileField
        field={field}
        entityName={entityName}
        value={typeof value === "string" ? value : ""}
        onChange={onChange}
        disabled={ro}
        invalid={invalid}
        describedById={describedById}
      />
    );
  }

  if (field.input === "boolean") {
    return (
      <label className="inline-flex items-center gap-2 text-sm text-ink">
        <input
          type="checkbox"
          className="h-4 w-4 rounded border-line text-brand focus:ring-brand"
          checked={value === true || value === "true"}
          disabled={ro}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span className="text-ink-muted">{field.label}</span>
      </label>
    );
  }

  if (field.input === "select") {
    return (
      <select
        className={INPUT_CLASS}
        value={String(value ?? "")}
        disabled={ro}
        {...a11y}
        onChange={(e) => onChange(e.target.value)}
      >
        {!field.required && <option value="">—</option>}
        {(field.enumValues ?? []).map((opt) => (
          <option key={opt} value={opt}>
            {enumLabel(field, opt)}
          </option>
        ))}
      </select>
    );
  }

  if (field.input === "textarea") {
    return (
      <textarea
        className={`${INPUT_CLASS} min-h-[80px]`}
        value={String(value ?? "")}
        disabled={ro}
        {...a11y}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }

  const htmlType =
    field.input === "number"
      ? "number"
      : field.input === "date"
        ? "date"
        : field.input === "datetime"
          ? "datetime-local"
          : field.input === "time"
            ? "time"
            : field.input === "email"
              ? "email"
              : "text";

  // A `number` input's implicit step is 1, which makes a legitimate `10.25` read as invalid. A
  // decimal field declares its scale, so the step is derived from the declaration, not guessed.
  // A time of day keeps its seconds, which the wire carries; a `time` input's implicit step drops them.
  const step =
    field.input === "time"
      ? "1"
      : field.decimal === undefined
        ? undefined
        : stepForScale(field.decimal.scale);

  return (
    <input
      type={htmlType}
      className={INPUT_CLASS}
      value={String(value ?? "")}
      disabled={ro}
      {...a11y}
      step={step}
      placeholder={
        field.input === "reference"
          ? tr("common.targetId", { target: field.referenceTarget ?? "" })
          : undefined
      }
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

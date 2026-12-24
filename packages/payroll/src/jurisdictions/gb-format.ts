/** `1,234` from a non-negative integer, without depending on the runtime's locale data. */
export function groupThousands(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** `£1,234.56` from pence, for the plain-English basis lines. */
export function formatGbp(pence: number): string {
  const abs = Math.abs(pence);
  return `${pence < 0 ? "-" : ""}£${groupThousands(Math.floor(abs / 100))}.${String(abs % 100).padStart(2, "0")}`;
}

/** `8%` or `1.85%` from basis points. */
export function formatBp(bp: number): string {
  return `${bp / 100}%`;
}

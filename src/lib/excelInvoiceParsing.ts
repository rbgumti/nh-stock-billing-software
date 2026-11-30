export interface ParsedExcelQuantity {
  medicineName: string;
  quantities: number[];
}

const QUANTITY_EXPRESSION = /^\s*=?\s*(\d+(?:\.\d+)?)(?:\s*\+\s*(\d+(?:\.\d+)?))*\s*$/;

export function parseQuantitySegments(value: unknown, formula?: unknown): number[] {
  const formulaText = typeof formula === "string" ? formula.trim() : "";
  const valueText = typeof value === "string" ? value.trim() : "";
  const preferred = formulaText && /^\s*=?\s*\d+(?:\.\d+)?(?:\s*\+\s*\d+(?:\.\d+)?)*\s*$/.test(formulaText)
    ? formulaText
    : valueText;

  if (preferred) {
    if (!QUANTITY_EXPRESSION.test(preferred)) return [];
    const text = preferred.replace(/^\s*=?\s*/, "");
    const quantities = text.split("+").map((part) => Number(part.trim()));
    return quantities.every((quantity) => Number.isFinite(quantity) && quantity > 0)
      ? quantities
      : [];
  }

  const numericValue = typeof value === "number" ? value : null;
  if (numericValue !== null && Number.isFinite(numericValue) && numericValue > 0) {
    return [numericValue];
  }

  const resultValue = typeof value === "object" && value !== null && "result" in value
    ? (value as { result?: unknown }).result
    : null;
  if (typeof resultValue === "number" && Number.isFinite(resultValue) && resultValue > 0) {
    return [resultValue];
  }

  return [];
}

export function getAppendedQuantitySegments(previous: number[], current: number[]): number[] | null {
  if (current.length < previous.length) return null;

  const samePrefix = previous.every((quantity, index) => {
    const nextQuantity = current[index];
    return typeof nextQuantity === "number" && Math.abs(nextQuantity - quantity) < 1e-9;
  });

  return samePrefix ? current.slice(previous.length) : null;
}
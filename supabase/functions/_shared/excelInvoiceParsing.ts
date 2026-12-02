export function parseQuantitySegments(value: unknown, formula?: unknown): number[] {
  const formulaText = typeof formula === "string" ? formula.trim() : "";
  const valueText = typeof value === "string" ? value.trim() : "";
  const explicitFormula = /^\s*=?\s*\d+(?:\s*\+\s*\d+)*\s*$/.test(formulaText)
    ? formulaText
    : "";
  const preferred = explicitFormula || valueText;

  if (preferred) {
    if (!/^\s*=?\s*\d+(?:\s*\+\s*\d+)*\s*$/.test(preferred)) return [];
    const quantities = preferred.replace(/^\s*=?\s*/, "").split("+").map((part) => Number(part.trim()));
    return quantities.every((quantity) => Number.isSafeInteger(quantity) && quantity > 0)
      ? quantities
      : [];
  }

  const numericValue = typeof value === "number" ? value : null;
  if (numericValue !== null && Number.isSafeInteger(numericValue) && numericValue > 0) {
    return [numericValue];
  }

  const resultValue = typeof value === "object" && value !== null && "result" in value
    ? (value as { result?: unknown }).result
    : null;
  if (typeof resultValue === "number" && Number.isSafeInteger(resultValue) && resultValue > 0) {
    return [resultValue];
  }

  return [];
}

export function getAppendedQuantitySegments(previous: number[], current: number[]): number[] | null {
  if (current.length < previous.length) return null;
  const samePrefix = previous.every((quantity, index) => current[index] === quantity);
  return samePrefix ? current.slice(previous.length) : null;
}
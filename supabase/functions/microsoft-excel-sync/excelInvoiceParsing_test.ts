import { getAppendedQuantitySegments, parseQuantitySegments } from "../_shared/excelInvoiceParsing.ts";

function assertEqual(actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`Expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`);
  }
}

Deno.test("20+20+20 remains three separate invoice quantities", () => {
  assertEqual(parseQuantitySegments("20+20+20"), [20, 20, 20]);
});

Deno.test("formula terms are used before the calculated total", () => {
  assertEqual(parseQuantitySegments(60, "=20+20+20"), [20, 20, 20]);
});

Deno.test("only appended terms are returned on later checks", () => {
  assertEqual(getAppendedQuantitySegments([20], [20, 20, 20]), [20, 20]);
  assertEqual(getAppendedQuantitySegments([20, 20, 20], [20, 20, 20]), []);
});

Deno.test("an edited earlier term is not counted as a new entry", () => {
  assertEqual(getAppendedQuantitySegments([20], [25, 20]), null);
});
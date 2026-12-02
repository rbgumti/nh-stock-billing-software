import { describe, expect, it } from "bun:test";
import { getAppendedQuantitySegments, parseQuantitySegments } from "./excelInvoiceParsing";

describe("Excel invoice quantity parsing", () => {
  it("keeps each term in 20+20+20 as a separate invoice quantity", () => {
    expect(parseQuantitySegments("20+20+20")).toEqual([20, 20, 20]);
  });

  it("reads formula terms before the calculated total", () => {
    expect(parseQuantitySegments(60, "=20+20+20")).toEqual([20, 20, 20]);
  });

  it("processes only appended terms and avoids duplicates on repeat checks", () => {
    expect(getAppendedQuantitySegments([20], [20, 20, 20])).toEqual([20, 20]);
    expect(getAppendedQuantitySegments([20, 20, 20], [20, 20, 20])).toEqual([]);
  });

  it("does not process a correction to an earlier term as a new entry", () => {
    expect(getAppendedQuantitySegments([20], [25, 20])).toBeNull();
  });
});
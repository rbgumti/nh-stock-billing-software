import { describe, expect, it } from "bun:test";
import { getAppendedQuantitySegments, parseQuantitySegments } from "./excelInvoiceParsing";

describe("Excel invoice quantity parsing", () => {
  it("creates one quantity segment for each term in 20+20+20", () => {
    expect(parseQuantitySegments("20+20+20")).toEqual([20, 20, 20]);
  });

  it("keeps formula terms separate instead of collapsing their total", () => {
    expect(parseQuantitySegments(60, "=20+20+20")).toEqual([20, 20, 20]);
  });

  it("returns only newly appended segments and does not repeat unchanged entries", () => {
    expect(getAppendedQuantitySegments([20], [20, 20, 20])).toEqual([20, 20]);
    expect(getAppendedQuantitySegments([20, 20, 20], [20, 20, 20])).toEqual([]);
  });

  it("does not treat an edited earlier quantity as a new entry", () => {
    expect(getAppendedQuantitySegments([20], [25, 20])).toBeNull();
  });
});
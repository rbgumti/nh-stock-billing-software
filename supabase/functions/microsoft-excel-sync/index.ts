import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { z } from "npm:zod@3.23.8";
import { createServiceClient, getInvoiceUser } from "../_shared/appUserAuth.ts";
import { appUserReconnectRequired } from "../_shared/appUserConnector.ts";
import { getConnectionForUser, setReconnectRequired } from "../_shared/appUserConnections.ts";
import { getAppendedQuantitySegments, parseQuantitySegments } from "../_shared/excelInvoiceParsing.ts";
import {
  MicrosoftGraphError,
  responseJson,
  workbookReference,
  workbookRequest,
} from "../_shared/microsoftExcelWorkbook.ts";

const RequestSchema = z.object({ worksheetId: z.string().min(1).max(255).optional() });
const CLIENT_KEY_ENV = "MICROSOFT_EXCEL_APP_USER_CONNECTOR_CLIENT_API_KEY";
const PAGE_SIZE = 1000;
const DEFAULT_PATIENT_NAME = "TEST Test";

type WorksheetInfo = { id: string; name: string };
type SheetRange = { address?: string; rowCount?: number; columnCount?: number };
type ExcelRange = { values?: unknown[][]; formulas?: unknown[][]; text?: unknown[][] };
type SheetRow = { row_number: number; medicine_name: string; quantities: number[] };
type StockItem = {
  item_id: number;
  name: string;
  current_stock: number;
  mrp: number | null;
  unit_price: number;
  batch_no: string | null;
  expiry_date: string | null;
  is_active: boolean;
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function applyMedicineAliases(raw: string): string {
  if (/^boquit\s*lite$/i.test(raw.trim())) return "Boquit Lite 0.4 mg";
  return raw.trim();
}

function normalizeMedicineName(raw: string): string {
  return applyMedicineAliases(raw)
    .toLowerCase()
    .replace(/[\u2010-\u2015]/g, "-")
    .replace(/\b(mg|tab|tablet|tabs|cap|capsule|ml)\b/g, " ")
    .replace(/[^a-z0-9.]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function compactMedicineName(raw: string): string {
  return normalizeMedicineName(raw).replace(/[^a-z0-9]/g, "");
}

function editDistanceAtMostOne(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
      continue;
    }
    edits += 1;
    if (edits > 1) return false;
    if (a.length > b.length) i += 1;
    else if (b.length > a.length) j += 1;
    else {
      i += 1;
      j += 1;
    }
  }
  return edits + (i < a.length ? 1 : 0) + (j < b.length ? 1 : 0) <= 1;
}

function numericTokens(raw: string): string[] {
  const found = raw.toLowerCase().match(/\d+(?:\.\d+)?/g);
  return found ? [...found].sort() : [];
}

function medicineNamesMatch(sheetName: string, stockName: string): boolean {
  const sheet = normalizeMedicineName(sheetName);
  const stock = normalizeMedicineName(stockName);
  if (!sheet || !stock) return false;
  const sheetNumbers = numericTokens(sheetName);
  const stockNumbers = numericTokens(stockName);
  if (sheetNumbers.length && stockNumbers.length && sheetNumbers.join(",") !== stockNumbers.join(",")) return false;
  if (sheet === stock) return true;
  const sheetCompact = compactMedicineName(sheetName);
  const stockCompact = compactMedicineName(stockName);
  if (sheetCompact === stockCompact) return true;
  const sheetWithoutNumbers = sheetCompact.replace(/\d+/g, "");
  const stockWithoutNumbers = stockCompact.replace(/\d+/g, "");
  if (sheetWithoutNumbers && sheetWithoutNumbers === stockWithoutNumbers) return true;
  return sheetCompact.length >= 6 && stockCompact.length >= 6 && editDistanceAtMostOne(sheetCompact, stockCompact);
}

function cellText(value: unknown, fallback: unknown): string {
  const source = value ?? fallback;
  if (typeof source === "string") return source.trim();
  if (typeof source === "number") return String(source);
  return "";
}

async function getWorksheetRows(
  connectionAPIKey: string,
  workbookPath: string,
  worksheet: WorksheetInfo,
  userId: string,
): Promise<SheetRow[]> {
  const worksheetPath = `${workbookPath}/worksheets/${encodeURIComponent(worksheet.id)}`;
  const usedRangeResponse = await workbookRequest(
    connectionAPIKey,
    `${worksheetPath}/usedRange(valuesOnly=true)?$select=address,rowCount,columnCount`,
  );
  if (await appUserReconnectRequired(usedRangeResponse)) {
    await setReconnectRequired(userId, "microsoft_excel");
    throw new Error("RECONNECT_REQUIRED");
  }
  const usedRange = await responseJson<SheetRange>(usedRangeResponse);
  const addressRows = String(usedRange.address || "").match(/\d+/g);
  const lastRow = addressRows?.length ? Number(addressRows[addressRows.length - 1]) : Number(usedRange.rowCount || 0);
  if (!Number.isSafeInteger(lastRow) || lastRow < 1) return [];

  const rows: SheetRow[] = [];
  for (let firstRow = 1; firstRow <= lastRow; firstRow += PAGE_SIZE) {
    const finalRow = Math.min(lastRow, firstRow + PAGE_SIZE - 1);
    const rangeResponse = await workbookRequest(
      connectionAPIKey,
      `${worksheetPath}/range(address='A${firstRow}:F${finalRow}')`,
    );
    if (await appUserReconnectRequired(rangeResponse)) {
      await setReconnectRequired(userId, "microsoft_excel");
      throw new Error("RECONNECT_REQUIRED");
    }
    const range = await responseJson<ExcelRange>(rangeResponse);
    for (let offset = 0; offset < (range.values || []).length; offset += 1) {
      const values = range.values?.[offset] || [];
      const formulas = range.formulas?.[offset] || [];
      const texts = range.text?.[offset] || [];
      const medicineName = cellText(values[0], texts[0]);
      const quantities = parseQuantitySegments(values[5], formulas[5]);
      if (medicineName || quantities.length) {
        rows.push({ row_number: firstRow + offset, medicine_name: medicineName, quantities });
      }
    }
  }
  return rows;
}

async function getAllStockItems(): Promise<StockItem[]> {
  const admin = createServiceClient();
  const items: StockItem[] = [];
  let offset = 0;
  while (true) {
    const { data, error } = await admin
      .from("stock_items")
      .select("item_id,name,current_stock,mrp,unit_price,batch_no,expiry_date,is_active")
      .range(offset, offset + PAGE_SIZE - 1);
    if (error) throw error;
    const page = (data || []) as StockItem[];
    items.push(...page);
    if (page.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  }
  return items;
}

function chooseStockItem(name: string, quantity: number, stockItems: StockItem[]): StockItem | null {
  const candidates = stockItems.filter((item) => item.is_active && medicineNamesMatch(name, item.name));
  candidates.sort((a, b) => {
    const aCanFill = a.current_stock >= quantity;
    const bCanFill = b.current_stock >= quantity;
    if (aCanFill !== bCanFill) return aCanFill ? -1 : 1;
    const aExpiry = a.expiry_date ? new Date(a.expiry_date).getTime() : Number.POSITIVE_INFINITY;
    const bExpiry = b.expiry_date ? new Date(b.expiry_date).getTime() : Number.POSITIVE_INFINITY;
    return aExpiry - bExpiry;
  });
  return candidates[0] || null;
}

async function getAllSyncRows(workbookKey: string, worksheetId: string) {
  const admin = createServiceClient();
  const allRows: Array<{ row_number: number; medicine_name: string; last_quantities: number[] }> = [];
  let offset = 0;
  while (true) {
    const { data, error } = await admin
      .from("excel_invoice_sync_rows")
      .select("row_number,medicine_name,last_quantities")
      .eq("workbook_id", workbookKey)
      .eq("worksheet_id", worksheetId)
      .range(offset, offset + PAGE_SIZE - 1);
    if (error) throw error;
    const page = (data || []) as Array<{ row_number: number; medicine_name: string; last_quantities: number[] }>;
    allRows.push(...page);
    if (page.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  }
  return allRows;
}

async function listWorksheets(connectionAPIKey: string, workbookPath: string, userId: string) {
  const response = await workbookRequest(connectionAPIKey, `${workbookPath}/worksheets?$select=id,name`);
  if (await appUserReconnectRequired(response)) {
    await setReconnectRequired(userId, "microsoft_excel");
    return { reconnectRequired: true as const };
  }
  const body = await responseJson<{ value?: WorksheetInfo[] }>(response);
  return { reconnectRequired: false as const, worksheets: (body.value || []).filter((sheet) => sheet.id && sheet.name) };
}

async function providerErrorResponse(response: Response, userId: string) {
  if (await appUserReconnectRequired(response)) {
    await setReconnectRequired(userId, "microsoft_excel");
    return jsonResponse({ connected: false, reconnectRequired: true, error: "Your Microsoft access needs to be renewed." });
  }
  const details = await response.text();
  console.error(`Microsoft workbook request failed [${response.status}]: ${details}`);
  const message = response.status === 403 || response.status === 404
    ? "This Microsoft account cannot open the selected workbook. Check that the account has access to it."
    : "The workbook could not be read. Please try again.";
  return jsonResponse({ error: message, providerStatus: response.status }, 502);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed." }, 405);

  const auth = await getInvoiceUser(req);
  if (!auth.ok) return jsonResponse({ error: auth.error }, auth.status);

  const bodyValue = await req.json().catch(() => null);
  const parsed = RequestSchema.safeParse(bodyValue);
  if (!parsed.success) return jsonResponse({ error: "The selected worksheet is invalid." }, 400);

  if (!Deno.env.get(CLIENT_KEY_ENV) || !Deno.env.get("APP_USER_CONNECTION_KEY_SECRET")) {
    return jsonResponse({ connected: false, setupRequired: true, error: "Microsoft Excel access is not configured for this workspace yet." });
  }

  try {
    const connection = await getConnectionForUser(auth.user.id, "microsoft_excel");
    if (!connection) return jsonResponse({ connected: false, setupRequired: false });
    if (connection.reconnectRequired) {
      return jsonResponse({ connected: false, reconnectRequired: true, error: "Your Microsoft access needs to be renewed." });
    }

    const resolved = await workbookReference(connection.connectionAPIKey);
    if (!resolved.response.ok) return await providerErrorResponse(resolved.response, auth.user.id);
    if (!resolved.workbook) return jsonResponse({ error: "The workbook could not be located." }, 502);

    const sheetResult = await listWorksheets(connection.connectionAPIKey, resolved.workbook.workbookPath, auth.user.id);
    if (sheetResult.reconnectRequired) {
      return jsonResponse({ connected: false, reconnectRequired: true, error: "Your Microsoft access needs to be renewed." });
    }

    if (!parsed.data.worksheetId) {
      return jsonResponse({ connected: true, worksheets: sheetResult.worksheets });
    }

    const worksheet = sheetResult.worksheets.find((sheet) => sheet.id === parsed.data.worksheetId);
    if (!worksheet) return jsonResponse({ error: "Choose a worksheet from this workbook." }, 400);

    const rows = await getWorksheetRows(
      connection.connectionAPIKey,
      resolved.workbook.workbookPath,
      worksheet,
      auth.user.id,
    );
    const admin = createServiceClient();
    const { data: workbookState, error: workbookStateError } = await admin
      .from("excel_invoice_sync_workbooks")
      .select("baseline_complete")
      .eq("workbook_id", resolved.workbook.workbookKey)
      .eq("worksheet_id", worksheet.id)
      .maybeSingle();
    if (workbookStateError) throw workbookStateError;

    if (!workbookState?.baseline_complete) {
      const { error: baselineError } = await admin.rpc("initialize_excel_invoice_baseline", {
        p_workbook_id: resolved.workbook.workbookKey,
        p_worksheet_id: worksheet.id,
        p_rows: rows,
      });
      if (baselineError) throw baselineError;
      return jsonResponse({
        success: true,
        connected: true,
        baselineInitialized: true,
        worksheet: worksheet.name,
        attempted: 0,
        created: 0,
        skipped: 0,
        created_invoices: [],
        errors: [],
      });
    }

    const storedRows = await getAllSyncRows(resolved.workbook.workbookKey, worksheet.id);
    const storedByRow = new Map(storedRows.map((row) => [row.row_number, row]));
    let stockItems: StockItem[] | null = null;
    let patient: { id: string; patient_name: string; phone: string | null } | null = null;
    const createdInvoices: Array<{ row: number; position: number; medicine: string; qty: number; invoice_id: string; invoice_number: string }> = [];
    const errors: Array<{ row: number; position: number; medicine: string; qty: number; reason: string }> = [];
    const warnings: Array<{ row: number; position: number; medicine: string; qty: number; reason: string }> = [];
    let attempted = 0;

    for (const row of rows) {
      const existing = storedByRow.get(row.row_number);
      const previousQuantities = existing?.last_quantities || [];
      const previousMedicine = existing?.medicine_name?.trim() || "";
      const newSegments = getAppendedQuantitySegments(previousQuantities, row.quantities);

      if (newSegments === null) {
        errors.push({ row: row.row_number, position: 0, medicine: row.medicine_name, qty: 0, reason: "Earlier quantities changed or were removed; no duplicate invoice was created." });
        continue;
      }

      if (previousMedicine && row.medicine_name && !medicineNamesMatch(previousMedicine, row.medicine_name)) {
        errors.push({ row: row.row_number, position: 0, medicine: row.medicine_name, qty: 0, reason: "The medicine name changed on a row that was already synced." });
        continue;
      }

      if (newSegments.length && !row.medicine_name) {
        errors.push({ row: row.row_number, position: 0, medicine: "", qty: 0, reason: "Column A needs a medicine name before its issued quantity can be invoiced." });
        continue;
      }

      let rowHasFailure = false;
      for (let index = 0; index < newSegments.length; index += 1) {
        const quantity = newSegments[index];
        const segmentIndex = previousQuantities.length + index;
        attempted += 1;

        if (!stockItems) stockItems = await getAllStockItems();
        const matchedStock = chooseStockItem(row.medicine_name, quantity, stockItems);
        if (!matchedStock) {
          errors.push({ row: row.row_number, position: segmentIndex + 1, medicine: row.medicine_name, qty: quantity, reason: "No active stock match was found, so no priced invoice could be created." });
          rowHasFailure = true;
          continue;
        }

        const unitPrice = Number(matchedStock.mrp || matchedStock.unit_price || 0);
        if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
          errors.push({ row: row.row_number, position: segmentIndex + 1, medicine: row.medicine_name, qty: quantity, reason: "No valid MRP or selling price was found for this medicine." });
          rowHasFailure = true;
          continue;
        }

        if (!patient) {
          const { data, error } = await admin
            .from("patients")
            .select("id,patient_name,phone")
            .ilike("patient_name", DEFAULT_PATIENT_NAME)
            .limit(1)
            .maybeSingle();
          if (error) throw error;
          patient = data;
        }
        if (!patient) {
          errors.push({ row: row.row_number, position: segmentIndex + 1, medicine: row.medicine_name, qty: quantity, reason: `The default invoice patient "${DEFAULT_PATIENT_NAME}" was not found.` });
          rowHasFailure = true;
          continue;
        }

        const medicineName = applyMedicineAliases(row.medicine_name);
        const { data: invoiceResult, error: invoiceError } = await admin.rpc("create_excel_sync_invoice", {
          p_workbook_id: resolved.workbook.workbookKey,
          p_worksheet_id: worksheet.id,
          p_sheet_name: worksheet.name,
          p_row_number: row.row_number,
          p_segment_index: segmentIndex,
          p_quantity: quantity,
          p_medicine_name: medicineName,
          p_patient_id: patient.id,
          p_patient_name: patient.patient_name,
          p_patient_phone: patient.phone || "",
          p_created_by: auth.user.id,
          p_stock_item_id: matchedStock.item_id,
          p_unit_price: unitPrice,
          p_batch_no: matchedStock.batch_no,
          p_expiry_date: matchedStock.expiry_date,
        });
        if (invoiceError) {
          errors.push({ row: row.row_number, position: segmentIndex + 1, medicine: medicineName, qty: quantity, reason: invoiceError.message });
          rowHasFailure = true;
          continue;
        }

        const result = invoiceResult as { created?: boolean; invoice_id?: string; invoice_number?: string; stock_deducted?: boolean } | null;
        if (result?.created && result.invoice_id && result.invoice_number) {
          createdInvoices.push({
            row: row.row_number,
            position: segmentIndex + 1,
            medicine: medicineName,
            qty: quantity,
            invoice_id: result.invoice_id,
            invoice_number: result.invoice_number,
          });
          if (result.stock_deducted) matchedStock.current_stock -= quantity;
          else warnings.push({ row: row.row_number, position: segmentIndex + 1, medicine: medicineName, qty: quantity, reason: "Invoice created, but the available stock was too low to deduct this quantity." });
        }
      }

      if (!rowHasFailure) {
        const { error: stateError } = await admin
          .from("excel_invoice_sync_rows")
          .upsert({
            workbook_id: resolved.workbook.workbookKey,
            worksheet_id: worksheet.id,
            row_number: row.row_number,
            medicine_name: row.medicine_name,
            last_quantities: row.quantities,
            updated_at: new Date().toISOString(),
          }, { onConflict: "workbook_id,worksheet_id,row_number" });
        if (stateError) throw stateError;
      }
    }

    return jsonResponse({
      success: true,
      connected: true,
      worksheet: worksheet.name,
      attempted,
      created: createdInvoices.length,
      skipped: errors.length,
      errors,
      warnings,
      created_invoices: createdInvoices,
    });
  } catch (error) {
    if (error instanceof Error && error.message === "RECONNECT_REQUIRED") {
      return jsonResponse({ connected: false, reconnectRequired: true, error: "Your Microsoft access needs to be renewed." });
    }
    if (error instanceof MicrosoftGraphError) {
      console.error(`Microsoft workbook request failed [${error.status}]: ${error.details}`);
      const message = error.status === 403 || error.status === 404
        ? "This Microsoft account cannot open the selected workbook. Check that the account has access to it."
        : "The workbook could not be read. Please try again.";
      return jsonResponse({ error: message, providerStatus: error.status }, 502);
    }
    console.error("Microsoft Excel invoice sync failed:", error);
    return jsonResponse({
      success: false,
      error: error instanceof Error ? error.message : "The workbook could not be synced.",
    }, 500);
  }
});
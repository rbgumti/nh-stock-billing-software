import { useState } from "react";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { FileUp, Loader2, FileSpreadsheet, Trash2 } from "lucide-react";
import { toast } from "@/hooks/use-toast";
import ExcelJS from "exceljs";
import { supabase } from "@/integrations/supabase/client";

export interface SyncSummary {
  created: number;
  skipped: number;
  worksheet?: string;
  invoiceIds?: string[];
}

interface ParsedWorkbookRow { row: number; medicineName: string; quantities: number[]; rate: number | null; }

interface SyncResult {
  success: boolean;
  worksheet?: string;
  attempted?: number;
  created?: number;
  errors?: Array<{ row: number; position: number; medicine: string; qty: number; reason: string }>;
  created_invoices?: Array<{ row: number; position: number; medicine: string; qty: number; invoice_id?: string; invoice_number: string }>;
  debug?: boolean;
  error?: string;
}

type SyncTask = { rowSheet: number; medName: string; position: number; qty: number; rate: number | null };

const getFinancialYearSuffix = (): string => {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  const startYear = month >= 4 ? year : year - 1;
  return `${String(startYear).slice(-2)}-${String(startYear + 1).slice(-2)}`;
};

const invoiceSequence = (invoiceNumber: string | null | undefined, prefix: string): number | null => {
  if (!invoiceNumber?.startsWith(prefix)) return null;
  const suffix = invoiceNumber.slice(prefix.length).trim();
  if (!/^\d+$/.test(suffix)) return null;
  const parsed = Number(suffix);
  return Number.isFinite(parsed) ? parsed : null;
};

const getNextInvoiceSequence = async (prefix: string): Promise<number> => {
  let from = 0;
  const pageSize = 1000;
  let maxSeq = 0;

  while (true) {
    const { data, error } = await supabase
      .from("invoices")
      .select("invoice_number")
      .like("invoice_number", `${prefix}%`)
      .range(from, from + pageSize - 1);
    if (error) throw error;

    (data || []).forEach((row) => {
      maxSeq = Math.max(maxSeq, invoiceSequence(row.invoice_number, prefix) || 0);
    });

    if (!data || data.length < pageSize) break;
    from += pageSize;
  }

  return maxSeq + 1;
};

const applyMedicineAliases = (raw: string): string => {
  const lower = String(raw).toLowerCase().trim();
  // Sheet uses "Boquit Lite" — treat as "Boquit Lite 0.4 mg" everywhere
  if (/^boquit\s*lite$/i.test(lower)) return "Boquit Lite 0.4 mg";
  return raw;
};

const normalizeMedicineName = (raw: string): string => applyMedicineAliases(raw)
  .toLowerCase()
  .replace(/[\u2010-\u2015]/g, "-")
  .replace(/\b(mg|tab|tablet|tabs|cap|capsule|ml)\b/g, " ")
  .replace(/[^a-z0-9.]+/g, " ")
  .replace(/\s+/g, " ")
  .trim();

const compactMedicineName = (raw: string): string => normalizeMedicineName(raw).replace(/[^a-z0-9]/g, "");

const editDistanceAtMostOne = (a: string, b: string): boolean => {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i += 1; j += 1; continue; }
    edits += 1;
    if (edits > 1) return false;
    if (a.length > b.length) i += 1;
    else if (b.length > a.length) j += 1;
    else { i += 1; j += 1; }
  }
  return edits + (i < a.length ? 1 : 0) + (j < b.length ? 1 : 0) <= 1;
};

const extractNumericTokens = (raw: string): string[] => {
  const matches = String(raw).toLowerCase().match(/\d+(?:\.\d+)?/g);
  return matches ? [...matches].sort() : [];
};

const medicineNamesMatch = (uploadedName: string, stockName: string): boolean => {
  const uploaded = normalizeMedicineName(uploadedName);
  const stock = normalizeMedicineName(stockName);
  if (!uploaded || !stock) return false;
  // Numeric tokens (dosages like 1, 2, 0.4) MUST match when BOTH sides have them
  // so WINAM 1 != WINAM 2. If only the sheet has a dosage (e.g. "VCLOD 0.1" vs
  // stock "VCLOD"), allow the match — stock often omits dosage from the name.
  const uTokens = extractNumericTokens(uploadedName);
  const sTokens = extractNumericTokens(stockName);
  if (uTokens.length && sTokens.length && uTokens.join(",") !== sTokens.join(",")) return false;
  if (uploaded === stock) return true;
  const uploadedCompact = compactMedicineName(uploadedName);
  const stockCompact = compactMedicineName(stockName);
  if (uploadedCompact === stockCompact) return true;
  // Strip numeric tokens for a name-only fallback comparison.
  const uCompactNoNum = uploadedCompact.replace(/\d+/g, "");
  const sCompactNoNum = stockCompact.replace(/\d+/g, "");
  if (uCompactNoNum && uCompactNoNum === sCompactNoNum) return true;
  return uploadedCompact.length >= 6 && stockCompact.length >= 6 && editDistanceAtMostOne(uploadedCompact, stockCompact);
};

const invoiceDateForWorksheet = (worksheetName: string, selectedDate?: string): string => {
  const now = new Date();
  const explicitDate = String(selectedDate || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(explicitDate)) {
    return new Date(`${explicitDate}T00:00:00.000Z`).toISOString();
  }
  const dayMatch = String(worksheetName || "").trim().match(/^(\d{1,2})$/);
  if (!dayMatch) return now.toISOString();
  const day = Number(dayMatch[1]);
  const istNow = new Date(now.getTime() + 330 * 60 * 1000);
  const sheetDate = new Date(Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), day));
  if (sheetDate.getUTCMonth() !== istNow.getUTCMonth() || sheetDate.getUTCDate() !== day) return now.toISOString();
  return sheetDate.toISOString();
};

const isSummaryRow = (medicineName: string): boolean => /^(brand|grand\s+total|total|summary|total\s+sale|total\s+as\s+per\s+sheet)$/i.test(medicineName.trim());

const syncInvoicesInBrowser = async (
  worksheetName: string,
  patientName: string,
  parsedRows: ParsedWorkbookRow[],
  invoiceDateOverride?: string,
): Promise<SyncResult> => {
  const { data: patientRow, error: patientError } = await supabase
    .from("patients")
    .select("id, patient_name, phone")
    .ilike("patient_name", patientName)
    .limit(1)
    .maybeSingle();
  if (patientError) throw patientError;
  if (!patientRow) throw new Error(`Patient "${patientName}" not found. Create them first.`);

  const tasks: SyncTask[] = [];
  for (const row of parsedRows) {
    const sheetRow = Number(row.row);
    const medName = String(row.medicineName || "").trim();
    const nums = Array.isArray(row.quantities) ? row.quantities.map(Number).filter((n) => Number.isFinite(n) && n > 0) : [];
    if (!sheetRow || !medName || isSummaryRow(medName) || !nums.length) continue;
    tasks.push({
      rowSheet: sheetRow,
      medName,
      position: 1,
      qty: nums.reduce((sum, n) => sum + n, 0),
      rate: typeof row.rate === "number" && Number.isFinite(row.rate) && row.rate > 0 ? row.rate : null,
    });
  }

  if (!tasks.length) return { success: true, worksheet: worksheetName, attempted: 0, created: 0, errors: [], created_invoices: [] };

  const fy = getFinancialYearSuffix();
  const prefix = `NH/INV-${fy}-`;
  let nextSeq = await getNextInvoiceSequence(prefix);

  const { data: stockRows, error: stockError } = await supabase
    .from("stock_items")
    .select("item_id, name, batch_no, expiry_date, current_stock, unit_price, mrp, is_active");
  if (stockError) throw stockError;
  const stockById = new Map<number, any>((stockRows || []).map((item: any) => [item.item_id, { ...item }]));

  const isValidExpiry = (date?: string | null): boolean => !!date && date !== "N/A" && !Number.isNaN(new Date(date).getTime());
  const pickFifoBatch = (name: string, qty: number) => {
    const candidates = Array.from(stockById.values()).filter((item: any) =>
      item.is_active && (item.current_stock ?? 0) >= qty && medicineNamesMatch(name, String(item.name || ""))
    );
    candidates.sort((a: any, b: any) => {
      const av = isValidExpiry(a.expiry_date), bv = isValidExpiry(b.expiry_date);
      if (!av && !bv) return 0;
      if (!av) return 1;
      if (!bv) return -1;
      return new Date(a.expiry_date).getTime() - new Date(b.expiry_date).getTime();
    });
    return candidates[0] || null;
  };

  const created: NonNullable<SyncResult["created_invoices"]> = [];
  const errors: NonNullable<SyncResult["errors"]> = [];
  const invoiceDate = invoiceDateForWorksheet(worksheetName, invoiceDateOverride);

  for (const task of tasks) {
    const batch = pickFifoBatch(task.medName, task.qty);
    const unitPrice = +Number(task.rate ?? batch?.mrp ?? batch?.unit_price ?? 0).toFixed(2);
    const lineTotal = +(unitPrice * task.qty).toFixed(2);
    const invoiceNumber = `${prefix}${String(nextSeq).padStart(4, "0")}`;
    nextSeq += 1;

    const { data: invoice, error: insertInvoiceError } = await supabase.from("invoices").insert({
      invoice_number: invoiceNumber,
      patient_id: patientRow.id,
      patient_name: patientRow.patient_name,
      patient_phone: patientRow.phone || "",
      invoice_date: invoiceDate,
      subtotal: lineTotal,
      discount: 0,
      tax: 0,
      total: lineTotal,
      status: "Paid",
      payment_status: "Paid",
      payment_method: "Cash",
      notes: `Auto-synced from uploaded sheet "${worksheetName}" row ${task.rowSheet}`,
    }).select("id, invoice_number").single();
    if (insertInvoiceError || !invoice) {
      errors.push({ row: task.rowSheet, position: task.position, medicine: task.medName, qty: task.qty, reason: `Invoice insert failed: ${insertInvoiceError?.message || "unknown"}` });
      continue;
    }

    const { error: itemError } = await supabase.from("invoice_items").insert({
      invoice_id: invoice.id,
      medicine_id: batch?.item_id ?? null,
      medicine_name: batch?.name ?? applyMedicineAliases(task.medName),
      batch_no: batch?.batch_no ?? null,
      expiry_date: batch?.expiry_date ?? null,
      mrp: batch?.mrp ?? unitPrice,
      quantity: task.qty,
      unit_price: unitPrice,
      total: lineTotal,
    });
    if (itemError) errors.push({ row: task.rowSheet, position: task.position, medicine: task.medName, qty: task.qty, reason: `Invoice item insert failed: ${itemError.message}` });

    if (batch) {
      const newStock = (batch.current_stock ?? 0) - task.qty;
      const { error: stockUpdateError } = await supabase.from("stock_items").update({ current_stock: newStock }).eq("item_id", batch.item_id);
      if (stockUpdateError) errors.push({ row: task.rowSheet, position: task.position, medicine: task.medName, qty: task.qty, reason: `Stock update failed: ${stockUpdateError.message}` });
      else stockById.set(batch.item_id, { ...batch, current_stock: newStock });
    }

    created.push({ row: task.rowSheet, position: task.position, medicine: task.medName, qty: task.qty, invoice_id: invoice.id, invoice_number: invoice.invoice_number || invoiceNumber });
  }

  return { success: true, worksheet: worksheetName, attempted: tasks.length, created: created.length, errors, created_invoices: created };
};


interface Props { onSynced?: (summary: SyncSummary) => void; }

export function FileSyncDialog({ onSynced }: Props) {
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [workbook, setWorkbook] = useState<ExcelJS.Workbook | null>(null);
  const [sheetNames, setSheetNames] = useState<string[]>([]);
  const [worksheetName, setWorksheetName] = useState("");
  const [previewCount, setPreviewCount] = useState<number | null>(null);
  const [patientName, setPatientName] = useState("TEST Test");
  const [invoiceDate, setInvoiceDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [loading, setLoading] = useState(false);
  const [debug] = useState(false);
  const [result, setResult] = useState<SyncResult | null>(null);
  const [deleteDate, setDeleteDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [deleting, setDeleting] = useState(false);
  const [syncMode, setSyncMode] = useState<"day" | "month">("day");
  const [monthValue, setMonthValue] = useState(() => new Date().toISOString().slice(0, 7));
  const [monthProgress, setMonthProgress] = useState<string | null>(null);


  const parseFormulaNumbers = (raw: unknown): number[] => {
    if (raw === null || raw === undefined) return [];
    let s = String(raw).trim();
    if (!s) return [];
    if (s.startsWith("=")) s = s.slice(1);
    // Only plain arithmetic of literal numbers is usable (no cell refs / functions)
    if (!s || /[a-zA-Z]/.test(s)) return [];
    if (!/^[\d+\-*/(),.\s]+$/.test(s)) return [];
    const nums = s.match(/\d+(?:\.\d+)?/g) || [];
    return nums.map(Number).filter((n) => Number.isFinite(n) && n > 0);
  };

  const totalFormulaNumbers = (raw: unknown): number | null => {
    const nums = parseFormulaNumbers(raw);
    if (!nums.length) return null;
    return nums.reduce((sum, n) => sum + n, 0);
  };

  const readQtyFromCell = (cell: ExcelJS.Cell): number[] => {
    const raw = cell.value as any;
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return [raw];
    if (raw && typeof raw === "object") {
      if (typeof raw.result === "number" && raw.result > 0) return [raw.result];
      if (raw.formula != null) {
        const t = totalFormulaNumbers(String(raw.formula));
        if (t && t > 0) return [t];
      }
      if (raw.sharedFormula != null && typeof raw.result === "number" && raw.result > 0) return [raw.result];
    }
    const fromValue = totalFormulaNumbers(raw);
    if (fromValue && fromValue > 0) return [fromValue];
    const fromText = totalFormulaNumbers(cell.text);
    return fromText && fromText > 0 ? [fromText] : [];
  };

  const parseSheet = (wb: ExcelJS.Workbook, name: string): ParsedWorkbookRow[] => {
    const ws = wb.getWorksheet(name);
    if (!ws) return [];
    const out: ParsedWorkbookRow[] = [];
    for (let rowNum = 1; rowNum <= ws.rowCount; rowNum += 1) {
      const row = ws.getRow(rowNum);
      const medicineName = String(row.getCell(1).text || row.getCell(1).value || "").trim();
      if (!medicineName || isSummaryRow(medicineName)) continue;
      const quantities = readQtyFromCell(row.getCell(5));
      if (!quantities.length) continue;
      const rateCell = row.getCell(9);
      const rateRaw = rateCell.value as any;
      let rate: number | null = null;
      if (typeof rateRaw === "number" && Number.isFinite(rateRaw)) rate = rateRaw;
      else if (rateRaw && typeof rateRaw === "object" && typeof rateRaw.result === "number") rate = rateRaw.result;
      else { const n = Number(String(rateCell.text ?? "").replace(/[^\d.]/g, "").trim()); if (Number.isFinite(n) && n > 0) rate = n; }
      out.push({ row: rowNum, medicineName, quantities, rate });
    }
    return out;
  };


  const onFile = async (f: File | null) => {
    setFile(f);
    setWorkbook(null);
    setSheetNames([]);
    setWorksheetName("");
    setPreviewCount(null);
    setResult(null);
    if (!f) return;
    try {
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(await f.arrayBuffer());
      const names = wb.worksheets.map((w) => w.name);
      setWorkbook(wb);
      setSheetNames(names);
      const today = String(new Date().getDate());
      const initial = names.includes(today) ? today : (names[names.length - 1] || "");
      setWorksheetName(initial);
      if (initial) setPreviewCount(parseSheet(wb, initial).length);
    } catch (e: unknown) {
      toast({ title: "Cannot read file", description: e instanceof Error ? e.message : String(e), variant: "destructive" });
    }
  };

  const onSheetChange = (name: string) => {
    setWorksheetName(name);
    if (workbook) setPreviewCount(parseSheet(workbook, name).length);
  };

  const syncOneSheet = async (sheetName: string, dateStr: string): Promise<SyncResult> => {
    const parsedRows = parseSheet(workbook!, sheetName);
    if (!parsedRows.length) {
      return { success: true, worksheet: sheetName, attempted: 0, created: 0, errors: [], created_invoices: [] };
    }
    const name = patientName.trim() || "TEST Test";
    try {
      const { data: r, error } = await supabase.functions.invoke("sync-invoices-from-file", {
        body: { worksheetName: sheetName, invoiceDate: dateStr, patientName: name, parsedRows, debug },
      });
      if (!error && r && (r as SyncResult).success) return r as SyncResult;
    } catch {
      // fall through to browser sync
    }
    return await syncInvoicesInBrowser(sheetName, name, parsedRows, dateStr);
  };

  const runSync = async () => {
    if (!workbook) {
      toast({ title: "Pick a file", description: "Upload a workbook first.", variant: "destructive" });
      return;
    }
    if (syncMode === "day" && !worksheetName) {
      toast({ title: "Pick a sheet", description: "Choose the worksheet to sync.", variant: "destructive" });
      return;
    }
    setLoading(true);
    setResult(null);
    setMonthProgress(null);
    try {
      if (syncMode === "day") {
        const parsedRows = parseSheet(workbook, worksheetName);
        if (!parsedRows.length) {
          throw new Error(`Sheet "${worksheetName}" has no rows with medicine names in column A and quantities in column E.`);
        }
        const syncResult = await syncOneSheet(worksheetName, invoiceDate);
        setResult(syncResult);
        if (syncResult.success) {
          toast({
            title: "Sync complete",
            description: `${syncResult.created ?? 0}/${syncResult.attempted ?? parsedRows.length} invoice(s) created${syncResult.errors?.length ? `, ${syncResult.errors.length} skipped` : ""}.`,
          });
          onSynced?.({
            created: syncResult.created ?? 0,
            skipped: syncResult.errors?.length ?? 0,
            worksheet: syncResult.worksheet,
            invoiceIds: syncResult.created_invoices?.map((i) => i.invoice_id).filter(Boolean) as string[] | undefined,
          });
        } else {
          toast({ title: "Sync failed", description: syncResult.error || "Unknown error", variant: "destructive" });
        }
        return;
      }

      // Whole month: every sheet named as a day number (1..31)
      const [yearStr, monthStr] = monthValue.split("-");
      const year = Number(yearStr);
      const month = Number(monthStr);
      if (!year || !month) throw new Error("Pick a valid month.");
      const daySheets = sheetNames
        .filter((n) => /^\d{1,2}$/.test(n.trim()) && Number(n.trim()) >= 1 && Number(n.trim()) <= 31)
        .sort((a, b) => Number(a) - Number(b));
      if (!daySheets.length) throw new Error("No day-numbered sheets (1–31) found in this workbook.");

      let created = 0;
      let attempted = 0;
      const allErrors: NonNullable<SyncResult["errors"]> = [];
      const allCreated: NonNullable<SyncResult["created_invoices"]> = [];
      const ids: string[] = [];

      for (const sheet of daySheets) {
        const day = Number(sheet);
        const daysInMonth = new Date(year, month, 0).getDate();
        if (day > daysInMonth) continue;
        const dateStr = `${yearStr}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
        setMonthProgress(`Syncing sheet "${sheet}" (${dateStr})…`);
        const r = await syncOneSheet(sheet, dateStr);
        if (!r.success) {
          allErrors.push({ row: 0, position: 0, medicine: `Sheet ${sheet}`, qty: 0, reason: r.error || "Sync failed" });
          continue;
        }
        created += r.created ?? 0;
        attempted += r.attempted ?? 0;
        (r.errors || []).forEach((e) => allErrors.push({ ...e, medicine: `[${sheet}] ${e.medicine}` }));
        (r.created_invoices || []).forEach((c) => {
          allCreated.push({ ...c, medicine: `[${sheet}] ${c.medicine}` });
          if (c.invoice_id) ids.push(c.invoice_id);
        });
      }

      const monthResult: SyncResult = {
        success: true,
        worksheet: `${monthValue} (${daySheets.length} sheet(s))`,
        attempted,
        created,
        errors: allErrors,
        created_invoices: allCreated,
      };
      setResult(monthResult);
      toast({ title: "Month sync complete", description: `${created}/${attempted} invoice(s) created${allErrors.length ? `, ${allErrors.length} skipped` : ""}.` });
      onSynced?.({ created, skipped: allErrors.length, worksheet: monthResult.worksheet, invoiceIds: ids });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      setResult({ success: false, error: msg });
      toast({ title: "Sync failed", description: msg, variant: "destructive" });
    } finally {
      setLoading(false);
      setMonthProgress(null);
    }
  };


  const runDeleteByDate = async () => {
    if (!deleteDate) return;
    const confirmed = window.confirm(`Delete ALL auto-synced invoices dated ${deleteDate}? This cannot be undone.`);
    if (!confirmed) return;
    setDeleting(true);
    try {
      const startIso = new Date(`${deleteDate}T00:00:00.000Z`).toISOString();
      const endIso = new Date(new Date(`${deleteDate}T00:00:00.000Z`).getTime() + 86400000).toISOString();
      const { data: rows, error: qErr } = await supabase
        .from("invoices")
        .select("id")
        .like("notes", "Auto-synced%")
        .gte("invoice_date", startIso)
        .lt("invoice_date", endIso);
      if (qErr) throw qErr;
      const ids = (rows || []).map((r) => r.id);
      if (!ids.length) {
        toast({ title: "Nothing to delete", description: `No auto-synced invoices found for ${deleteDate}.` });
        return;
      }
      const { error: itemErr } = await supabase.from("invoice_items").delete().in("invoice_id", ids);
      if (itemErr) throw itemErr;
      const { error: delErr } = await supabase.from("invoices").delete().in("id", ids);
      if (delErr) throw delErr;
      toast({ title: "Deleted", description: `Removed ${ids.length} synced invoice(s) for ${deleteDate}.` });
      onSynced?.({ created: 0, skipped: 0, worksheet: `delete-${deleteDate}` });
    } catch (e: unknown) {
      toast({ title: "Delete failed", description: e instanceof Error ? e.message : String(e), variant: "destructive" });
    } finally {
      setDeleting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" className="glass-subtle border-emerald-500/30 hover:border-emerald-500/60">
          <FileUp className="h-4 w-4 mr-2" />
          Sync from File
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Sync invoices from Excel file</DialogTitle>
          <DialogDescription>
            Upload an <code>.xlsx</code> workbook. Reads <strong>column A</strong> (medicine name) and{" "}
            <strong>column E</strong> (Issued to Patients) across the sheet. Each medicine row with a quantity
            creates one invoice using the total quantity from column E.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div>
            <Label htmlFor="fsFile">Workbook (.xlsx)</Label>
            <Input id="fsFile" type="file" accept=".xlsx,.xlsm"
              onChange={(e) => onFile(e.target.files?.[0] || null)} />
          </div>
          <div>
            <Label>Sync scope</Label>
            <div className="flex gap-2 mt-1">
              <Button type="button" size="sm" variant={syncMode === "day" ? "default" : "outline"}
                className="flex-1" onClick={() => setSyncMode("day")}>Single day</Button>
              <Button type="button" size="sm" variant={syncMode === "month" ? "default" : "outline"}
                className="flex-1" onClick={() => setSyncMode("month")}>Whole month</Button>
            </div>
          </div>

          {syncMode === "day" ? (
            <>
              {sheetNames.length > 0 && (
                <div>
                  <Label htmlFor="fsWs">Worksheet</Label>
                  <Select value={worksheetName} onValueChange={onSheetChange}>
                    <SelectTrigger id="fsWs"><SelectValue placeholder="Pick a sheet" /></SelectTrigger>
                    <SelectContent>
                      {sheetNames.map((n) => (
                        <SelectItem key={n} value={n}>{n}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {previewCount !== null && (
                    <p className="text-xs text-muted-foreground mt-1">
                      {previewCount === 0
                        ? "No quantities found in column E on this sheet."
                        : `Will attempt to create ${previewCount} invoice(s) from this sheet.`}
                    </p>
                  )}
                </div>
              )}
              <div>
                <Label htmlFor="fsDate">Invoice date</Label>
                <Input id="fsDate" type="date" value={invoiceDate} onChange={(e) => setInvoiceDate(e.target.value)} />
              </div>
            </>
          ) : (
            <div>
              <Label htmlFor="fsMonth">Month</Label>
              <Input id="fsMonth" type="month" value={monthValue} onChange={(e) => setMonthValue(e.target.value)} />
              <p className="text-xs text-muted-foreground mt-1">
                Every sheet named as a day number (1–31) is synced, each dated to that day of the selected month.
                {sheetNames.length > 0 && ` Found ${sheetNames.filter((n) => /^\d{1,2}$/.test(n.trim())).length} day sheet(s).`}
              </p>
            </div>
          )}

          <div>
            <Label htmlFor="fsPn">Patient name</Label>
            <Input id="fsPn" value={patientName} onChange={(e) => setPatientName(e.target.value)} />
          </div>
          <p className="text-xs text-muted-foreground">
            One invoice is created for each medicine row that has a quantity in
            the <strong>Issued to Patients</strong> column (E). Unit price uses the
            <strong> Rate</strong> column (I) when present.
          </p>
          {monthProgress && <p className="text-xs text-emerald-500">{monthProgress}</p>}
        </div>


        {result && (
          <div className="mt-3 max-h-48 overflow-auto rounded-md border border-border p-3 text-sm space-y-1">
            {result.success ? (
              <>
                <p className="font-medium">Worksheet: {result.worksheet} {result.debug && <span className="text-xs text-amber-500">(debug)</span>}</p>
                <p>Created: <strong>{result.created ?? 0}</strong>{typeof result.attempted === "number" && <> / {result.attempted} attempted</>}</p>
                {!!result.created_invoices?.length && (
                  <details className="mt-1">
                    <summary className="cursor-pointer text-xs text-muted-foreground">Show created invoices</summary>
                    <ul className="list-disc pl-4 text-xs mt-1">
                      {result.created_invoices.map((c, i) => (
                        <li key={i}>Row {c.row} — {c.medicine} × {c.qty} → {c.invoice_number}</li>
                      ))}
                    </ul>
                  </details>
                )}
                {!!result.errors?.length && (
                  <div className="mt-2">
                    <p className="text-destructive font-medium">Skipped: {result.errors.length}</p>
                    <ul className="list-disc pl-4 text-xs">
                      {result.errors.slice(0, 20).map((e, i) => (
                        <li key={i}>Row {e.row} #{e.position} — {e.medicine} × {e.qty}: {e.reason}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </>
            ) : (
              <p className="text-destructive">{result.error}</p>
            )}
          </div>
        )}

        <div className="mt-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 space-y-2">
          <Label className="text-sm font-medium text-destructive">Delete synced invoices by date</Label>
          <div className="flex gap-2 items-end">
            <div className="flex-1">
              <Label htmlFor="fsDelDate" className="text-xs">Invoice date</Label>
              <Input id="fsDelDate" type="date" value={deleteDate} onChange={(e) => setDeleteDate(e.target.value)} />
            </div>
            <Button variant="destructive" onClick={runDeleteByDate} disabled={deleting || !deleteDate}>
              {deleting ? <><Loader2 className="h-4 w-4 mr-2 animate-spin" />Deleting…</> : <><Trash2 className="h-4 w-4 mr-2" />Delete</>}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">Removes only auto-synced invoices (notes starting with "Auto-synced") for the selected date.</p>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)} disabled={loading}>Close</Button>
          <Button onClick={runSync} disabled={loading || !workbook || (syncMode === "day" && !worksheetName)}
            className="bg-gradient-to-r from-emerald-500 to-cyan text-white">
            {loading ? <><Loader2 className="h-4 w-4 mr-2 animate-spin" />Syncing…</>
              : <><FileSpreadsheet className="h-4 w-4 mr-2" />Sync Now</>}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

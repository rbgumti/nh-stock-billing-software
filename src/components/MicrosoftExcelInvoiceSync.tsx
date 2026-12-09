import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, FileSpreadsheet, Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useAuth } from "@/hooks/useAuthContext";
import { useStockStore } from "@/hooks/useStockStore";
import { invokeWithAuth } from "@/lib/invokeWithAuth";
import type { SyncSummary } from "@/components/FileSyncDialog";

const CONNECTOR_ID = "microsoft_excel";
const POLL_INTERVAL_MS = 60_000;

type WorksheetInfo = { id: string; name: string };

interface ConnectionStatus {
  connected?: boolean;
  setupRequired?: boolean;
  reconnectRequired?: boolean;
  worksheets?: WorksheetInfo[];
  error?: string;
}

interface SyncResponse extends ConnectionStatus {
  success?: boolean;
  baselineInitialized?: boolean;
  worksheet?: string;
  attempted?: number;
  created?: number;
  skipped?: number;
  errors?: Array<{ row: number; position: number; medicine: string; qty: number; reason: string }>;
  warnings?: Array<{ row: number; position: number; medicine: string; qty: number; reason: string }>;
  created_invoices?: Array<{ invoice_id?: string; invoice_number?: string }>;
}

interface Props {
  onSynced: (summary: SyncSummary) => void;
}

function waitForOAuthCompletion(popup: Window): Promise<void> {
  return new Promise((resolve, reject) => {
    let pollTimer: number | undefined;
    const timeout = window.setTimeout(() => {
      cleanup();
      reject(new Error("Microsoft sign-in timed out. Please try again."));
    }, 5 * 60 * 1000);

    const cleanup = () => {
      window.removeEventListener("message", onMessage);
      if (pollTimer !== undefined) window.clearInterval(pollTimer);
      window.clearTimeout(timeout);
    };

    const onMessage = (event: MessageEvent) => {
      const message = event.data as { type?: unknown; connectorId?: unknown; reason?: unknown; keepOpen?: unknown } | null;
      if (
        event.origin !== window.location.origin ||
        event.source !== popup ||
        message?.connectorId !== CONNECTOR_ID ||
        (message.type !== "appUserConnectorOAuthComplete" && message.type !== "appUserConnectorOAuthFailed")
      ) return;

      cleanup();
      if (message.type === "appUserConnectorOAuthComplete") resolve();
      else {
        const failure = new Error(typeof message.reason === "string" ? message.reason : "Microsoft sign-in did not finish.") as Error & { keepOpen?: boolean };
        failure.keepOpen = message.keepOpen === true;
        reject(failure);
      }
    };

    window.addEventListener("message", onMessage);
    pollTimer = window.setInterval(() => {
      if (!popup.closed) return;
      cleanup();
      reject(new Error("Microsoft sign-in was closed before it finished."));
    }, 500);
  });
}

function displayTime(timestamp: number): string {
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "numeric",
    minute: "2-digit",
  }).format(timestamp);
}

export function MicrosoftExcelInvoiceSync({ onSynced }: Props) {
  const { user } = useAuth();
  const { invalidateCache, forceRefresh } = useStockStore();
  const [status, setStatus] = useState<ConnectionStatus | null>(null);
  const [selectedWorksheet, setSelectedWorksheet] = useState("");
  const [checking, setChecking] = useState(true);
  const [connecting, setConnecting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [lastCheckedAt, setLastCheckedAt] = useState<number | null>(null);
  const [message, setMessage] = useState("");
  const [errors, setErrors] = useState<SyncResponse["errors"]>([]);
  const runningRef = useRef(false);
  const onSyncedRef = useRef(onSynced);
  const syncRef = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    onSyncedRef.current = onSynced;
  }, [onSynced]);

  const preferenceKey = user?.id ? `microsoft-excel-invoice-sheet:${user.id}` : "";

  const loadConnection = useCallback(async () => {
    setChecking(true);
    setMessage("");
    const { data, error } = await invokeWithAuth<ConnectionStatus>("microsoft-excel-sync", { body: {} });
    if (error) {
      setStatus(null);
      setMessage(error.message);
      setChecking(false);
      return;
    }

    const nextStatus = data || { connected: false };
    setStatus(nextStatus);
    if (nextStatus.connected) {
      const available = nextStatus.worksheets || [];
      const saved = preferenceKey ? window.localStorage.getItem(preferenceKey) || "" : "";
      const savedStillExists = available.some((sheet) => sheet.id === saved);
      if (savedStillExists) setSelectedWorksheet(saved);
      else if (available.length === 1) setSelectedWorksheet(available[0].id);
      else setSelectedWorksheet("");
    } else {
      setSelectedWorksheet("");
    }
    if (nextStatus.error) setMessage(nextStatus.error);
    setChecking(false);
  }, [preferenceKey]);

  useEffect(() => {
    void loadConnection();
  }, [loadConnection]);

  const runSync = useCallback(async () => {
    if (!status?.connected || !selectedWorksheet || runningRef.current || document.visibilityState === "hidden") return;
    runningRef.current = true;
    setSyncing(true);
    setMessage("");
    setErrors([]);

    try {
      const { data, error } = await invokeWithAuth<SyncResponse>("microsoft-excel-sync", {
        body: { worksheetId: selectedWorksheet },
      });
      if (error) throw error;
      if (data?.reconnectRequired) {
        setStatus((current) => ({ ...current, connected: false, reconnectRequired: true }));
        setMessage(data.error || "Your Microsoft access needs to be renewed.");
        return;
      }
      if (!data?.success) {
        setMessage(data?.error || "The workbook could not be checked.");
        return;
      }

      setLastCheckedAt(Date.now());
      if (data.baselineInitialized) {
        setMessage("Starting point saved. New issued quantities will create invoices.");
        return;
      }

      const created = data.created || 0;
      const skipped = data.skipped || 0;
      setErrors(data.errors || []);
      if (created > 0) {
        invalidateCache();
        await new Promise((resolve) => window.setTimeout(resolve, 300));
        forceRefresh();
      }
      if (created > 0 || skipped > 0) {
        const invoiceIds = (data.created_invoices || [])
          .map((invoice) => invoice.invoice_id)
          .filter((id): id is string => Boolean(id));
        onSyncedRef.current({
          created,
          skipped,
          worksheet: data.worksheet,
          invoiceIds,
        });
      }

      if (created) setMessage(`${created} invoice${created === 1 ? "" : "s"} created from this worksheet.`);
      else if (skipped) setMessage(skipped === 1 ? "1 new entry needs attention." : `${skipped} new entries need attention.`);
      else if (data.warnings?.length) setMessage("Invoices were created; some stock quantities could not be deducted.");
      else setMessage("Workbook checked. No new entries.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "The workbook could not be checked.");
    } finally {
      runningRef.current = false;
      setSyncing(false);
    }
  }, [forceRefresh, invalidateCache, selectedWorksheet, status?.connected]);

  useEffect(() => {
    syncRef.current = runSync;
  }, [runSync]);

  useEffect(() => {
    if (!status?.connected || !selectedWorksheet) return;
    void syncRef.current();
    const timer = window.setInterval(() => void syncRef.current(), POLL_INTERVAL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void syncRef.current();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [selectedWorksheet, status?.connected]);

  const connectMicrosoft = async () => {
    const popup = window.open("about:blank", "microsoft-excel-oauth", "width=600,height=720");
    if (!popup) {
      setMessage("Allow pop-ups to connect your Microsoft account.");
      return;
    }

    setConnecting(true);
    setMessage("");
    try {
      const { data, error } = await invokeWithAuth<{ authorizationUrl?: string }>("microsoft-excel-oauth-start", {
        body: { origin: window.location.origin },
      });
      if (error) throw error;
      if (!data?.authorizationUrl) throw new Error("Microsoft sign-in could not be started.");
      const completion = waitForOAuthCompletion(popup);
      popup.location.href = data.authorizationUrl;
      await completion;
      setMessage("Microsoft account connected.");
      await loadConnection();
    } catch (error) {
      if (!(error instanceof Error && "keepOpen" in error && error.keepOpen === true)) popup.close();
      setMessage(error instanceof Error ? error.message : "Microsoft sign-in did not finish.");
    } finally {
      setConnecting(false);
    }
  };

  const handleWorksheetChange = (worksheetId: string) => {
    setSelectedWorksheet(worksheetId);
    setErrors([]);
    if (preferenceKey) window.localStorage.setItem(preferenceKey, worksheetId);
  };

  const connected = Boolean(status?.connected);
  const setupRequired = Boolean(status?.setupRequired);
  const reconnectRequired = Boolean(status?.reconnectRequired);
  const worksheets = status?.worksheets || [];

  return (
    <Card className="glass-strong border-0 overflow-hidden">
      <CardContent className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-start gap-3">
          <div className="rounded-md bg-secondary/10 p-2 text-secondary">
            <FileSpreadsheet className="h-5 w-5" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <p className="font-semibold text-foreground">Microsoft Excel invoice sync</p>
            <p className="text-sm text-muted-foreground">
              {setupRequired
                ? "Microsoft access is not configured in this workspace yet."
                : connected
                  ? lastCheckedAt
                    ? `Connected · last checked ${displayTime(lastCheckedAt)} · while this page is open`
                    : "Connected · checks for new entries while this page is open"
                  : reconnectRequired
                    ? "Your Microsoft access needs to be renewed."
                    : "Each staff login connects its own Microsoft account."}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 sm:justify-end">
          {connected && worksheets.length > 1 && (
            <div className="min-w-[170px]">
              <Label className="sr-only" htmlFor="excel-invoice-worksheet">Worksheet</Label>
              <Select value={selectedWorksheet} onValueChange={handleWorksheetChange}>
                <SelectTrigger id="excel-invoice-worksheet" aria-label="Choose Excel worksheet">
                  <SelectValue placeholder="Choose worksheet" />
                </SelectTrigger>
                <SelectContent>
                  {worksheets.map((sheet) => (
                    <SelectItem key={sheet.id} value={sheet.id}>{sheet.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

          {connected && worksheets.length === 1 && (
            <span className="max-w-[180px] truncate text-sm text-muted-foreground" title={worksheets[0].name}>
              {worksheets[0].name}
            </span>
          )}

          {connected ? (
            <Button variant="outline" size="sm" onClick={() => void runSync()} disabled={syncing || !selectedWorksheet}>
              {syncing ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-2 h-4 w-4" />}
              Check now
            </Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void connectMicrosoft()}
              disabled={checking || connecting || setupRequired}
            >
              {connecting || checking
                ? <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                : reconnectRequired
                  ? <RefreshCw className="mr-2 h-4 w-4" />
                  : <FileSpreadsheet className="mr-2 h-4 w-4" />}
              {reconnectRequired ? "Reconnect Microsoft" : "Connect Microsoft"}
            </Button>
          )}
        </div>
      </CardContent>

      {(message || errors.length > 0) && (
        <div className="border-t border-border px-4 py-3 text-sm">
          {message && (
            <p className={`flex items-start gap-2 ${errors.length ? "text-destructive" : "text-muted-foreground"}`}>
              {errors.length ? <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" /> : <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />}
              <span>{message}</span>
            </p>
          )}
          {errors.length > 0 && (
            <ul className="mt-2 space-y-1 pl-6 text-muted-foreground">
              {errors.slice(0, 5).map((item, index) => (
                <li key={`${item.row}-${item.position}-${index}`}>
                  Row {item.row}{item.position > 0 ? `, entry ${item.position}` : ""}: {item.medicine || "Medicine"} — {item.reason}
                </li>
              ))}
            </ul>
          )}
          {setupRequired && (
            <p className="mt-2 text-xs text-muted-foreground">
              A workspace admin must finish the Microsoft Excel app connection setup before staff can connect.
            </p>
          )}
        </div>
      )}
    </Card>
  );
}
import { callAsAppUser } from "./appUserConnector.ts";
import { MICROSOFT_EXCEL_SCOPES } from "./appUserScopes.ts";

const GATEWAY_BASE_URL = "https://connector-gateway.lovable.dev";

export interface WorkbookReference {
  workbookKey: string;
  workbookPath: string;
}

export class MicrosoftGraphError extends Error {
  status: number;
  details: string;

  constructor(status: number, details: string) {
    super(`Microsoft workbook request failed [${status}]: ${details}`);
    this.status = status;
    this.details = details;
  }
}

function encodeShareUrl(url: string): string {
  const bytes = new TextEncoder().encode(url);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const base64Url = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  return `u!${base64Url}`;
}

async function stableWorkbookKey(shareId: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(shareId)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function workbookReference(connectionAPIKey: string): Promise<{
  response: Response;
  workbook: WorkbookReference | null;
}> {
  const sharedUrl = Deno.env.get("MICROSOFT_EXCEL_WORKBOOK_URL");
  if (!sharedUrl) throw new Error("The workbook link is not configured for invoice syncing.");

  const parsedUrl = new URL(sharedUrl);
  const permittedHosts = new Set(["onedrive.live.com", "1drv.ms"]);
  if (parsedUrl.protocol !== "https:" || !permittedHosts.has(parsedUrl.hostname.toLowerCase())) {
    throw new Error("The configured workbook link is not a supported OneDrive link.");
  }

  const shareId = encodeShareUrl(sharedUrl);
  const encodedShareId = encodeURIComponent(shareId).replace(/!/g, "%21");
  const response = await callAsAppUser({
    gatewayBaseUrl: GATEWAY_BASE_URL,
    connectionAPIKey,
    connectorId: "microsoft_excel",
    path: `/shares/${encodedShareId}/driveItem`,
    requiredScopes: MICROSOFT_EXCEL_SCOPES,
  });
  if (!response.ok) return { response, workbook: null };

  const body = await response.json().catch(() => null) as Record<string, unknown> | null;
  const driveItem = body && typeof body.driveItem === "object" && body.driveItem !== null
    ? body.driveItem as Record<string, unknown>
    : body;
  const itemId = typeof driveItem?.id === "string" ? driveItem.id : "";
  const parentReference = driveItem?.parentReference && typeof driveItem.parentReference === "object"
    ? driveItem.parentReference as Record<string, unknown>
    : null;
  const remoteItem = driveItem?.remoteItem && typeof driveItem.remoteItem === "object"
    ? driveItem.remoteItem as Record<string, unknown>
    : null;
  const remoteParent = remoteItem?.parentReference && typeof remoteItem.parentReference === "object"
    ? remoteItem.parentReference as Record<string, unknown>
    : null;
  const driveId = typeof parentReference?.driveId === "string"
    ? parentReference.driveId
    : typeof remoteParent?.driveId === "string"
      ? remoteParent.driveId
      : "";

  if (!itemId) throw new Error("The signed-in Microsoft account could not locate the configured workbook.");
  const workbookPath = driveId
    ? `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}/workbook`
    : `/me/drive/items/${encodeURIComponent(itemId)}/workbook`;

  return {
    response,
    workbook: { workbookKey: await stableWorkbookKey(shareId), workbookPath },
  };
}

export async function workbookRequest(
  connectionAPIKey: string,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  return callAsAppUser({
    gatewayBaseUrl: GATEWAY_BASE_URL,
    connectionAPIKey,
    connectorId: "microsoft_excel",
    path,
    init,
    requiredScopes: MICROSOFT_EXCEL_SCOPES,
  });
}

export async function responseJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const details = await response.text();
    throw new MicrosoftGraphError(response.status, details);
  }
  try {
    return await response.json() as T;
  } catch {
    throw new Error("Microsoft returned an unreadable workbook response.");
  }
}
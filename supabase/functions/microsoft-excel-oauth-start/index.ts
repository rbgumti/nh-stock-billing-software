import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { z } from "npm:zod@3.23.8";
import { authorizeAppUserOAuth } from "../_shared/appUserConnector.ts";
import { getInvoiceUser } from "../_shared/appUserAuth.ts";
import { MICROSOFT_EXCEL_SCOPES } from "../_shared/appUserScopes.ts";

const GATEWAY_BASE_URL = "https://connector-gateway.lovable.dev";
const CLIENT_KEY_ENV = "MICROSOFT_EXCEL_APP_USER_CONNECTOR_CLIENT_API_KEY";
const RequestSchema = z.object({ origin: z.string().url() });

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed." }, 405);

  const auth = await getInvoiceUser(req);
  if (!auth.ok) return jsonResponse({ error: auth.error }, auth.status);

  const bodyValue = await req.json().catch(() => null);
  const parsed = RequestSchema.safeParse(bodyValue);
  if (!parsed.success) return jsonResponse({ error: "A valid app address is required." }, 400);

  const origin = new URL(parsed.data.origin);
  const requestOrigin = req.headers.get("origin");
  const localHttp = origin.protocol === "http:" && ["localhost", "127.0.0.1"].includes(origin.hostname);
  if (!requestOrigin || origin.origin !== requestOrigin || (origin.protocol !== "https:" && !localHttp)) {
    return jsonResponse({ error: "The Microsoft connection must start from this app." }, 400);
  }

  const clientAPIKey = Deno.env.get(CLIENT_KEY_ENV);
  const connectionSecret = Deno.env.get("APP_USER_CONNECTION_KEY_SECRET");
  if (!clientAPIKey || !connectionSecret) {
    return jsonResponse({
      error: "Microsoft Excel access is not configured for this workspace yet. A workspace admin must finish the Microsoft app connection setup.",
      setupRequired: true,
    }, 503);
  }

  try {
    const returnUrl = new URL("/oauth/microsoft-excel/return", origin).toString();
    const { authorizationUrl } = await authorizeAppUserOAuth({
      gatewayBaseUrl: GATEWAY_BASE_URL,
      connectorId: "microsoft_excel",
      appUserId: auth.user.id,
      clientAPIKey,
      returnUrl,
      credentialsConfiguration: {
        scopes: MICROSOFT_EXCEL_SCOPES,
        domain_hint: "consumers",
        prompt: "select_account",
      },
    });
    return jsonResponse({ authorizationUrl });
  } catch (error) {
    console.error("Microsoft Excel authorization start failed:", error);
    return jsonResponse({
      error: error instanceof Error ? error.message : "Could not start the Microsoft connection.",
    }, 502);
  }
});
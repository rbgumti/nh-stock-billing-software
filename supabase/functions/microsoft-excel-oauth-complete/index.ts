import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { z } from "npm:zod@3.23.8";
import { exchangeAppUserOAuthCode } from "../_shared/appUserConnector.ts";
import { getInvoiceUser } from "../_shared/appUserAuth.ts";
import { saveConnectionKeyForUser } from "../_shared/appUserConnections.ts";

const GATEWAY_BASE_URL = "https://connector-gateway.lovable.dev";
const RequestSchema = z.object({ code: z.string().min(1).max(4096) });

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
  if (!parsed.success) return jsonResponse({ error: "The Microsoft sign-in response is invalid." }, 400);

  const clientAPIKey = Deno.env.get("MICROSOFT_EXCEL_APP_USER_CONNECTOR_CLIENT_API_KEY");
  if (!clientAPIKey || !Deno.env.get("APP_USER_CONNECTION_KEY_SECRET")) {
    return jsonResponse({ error: "Microsoft Excel access is not configured for this workspace yet." }, 503);
  }

  try {
    const { connectionAPIKey } = await exchangeAppUserOAuthCode(GATEWAY_BASE_URL, parsed.data.code);
    await saveConnectionKeyForUser(auth.user.id, "microsoft_excel", connectionAPIKey);
    return jsonResponse({ ok: true, connected: true });
  } catch (error) {
    console.error("Microsoft Excel authorization completion failed:", error);
    return jsonResponse({
      error: error instanceof Error ? error.message : "Could not complete the Microsoft connection.",
    }, 502);
  }
});
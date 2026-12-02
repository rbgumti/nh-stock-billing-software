import { createClient, type User } from "npm:@supabase/supabase-js@2";

export type RequestUserResult =
  | { ok: true; user: User; userClient: ReturnType<typeof createClient> }
  | { ok: false; status: number; error: string };

export async function getInvoiceUser(req: Request): Promise<RequestUserResult> {
  const authorization = req.headers.get("Authorization");
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  if (!authorization || !supabaseUrl || !anonKey) {
    return { ok: false, status: 401, error: "Sign in to continue." };
  }

  const userClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authorization } },
  });
  const { data: { user }, error: authError } = await userClient.auth.getUser();
  if (authError || !user) {
    return { ok: false, status: 401, error: "Your sign-in has expired. Sign in again." };
  }

  const { data: roleRows, error: roleError } = await userClient
    .from("user_roles")
    .select("role")
    .eq("user_id", user.id);
  if (roleError) {
    return { ok: false, status: 403, error: "Your invoice access could not be verified." };
  }

  const invoiceRoles = new Set(["admin", "manager", "billing", "pharma"]);
  if (!(roleRows || []).some((row) => invoiceRoles.has(String(row.role)))) {
    return { ok: false, status: 403, error: "You do not have access to invoice syncing." };
  }

  return { ok: true, user, userClient };
}

export function createServiceClient() {
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error("The secure invoice service is not configured.");
  }
  return createClient(supabaseUrl, serviceRoleKey);
}
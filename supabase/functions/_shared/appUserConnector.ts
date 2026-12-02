function requireWorkspaceKey(): string {
  const key = Deno.env.get("LOVABLE_API_KEY");
  if (!key) throw new Error("Microsoft account access is not available in this workspace yet.");
  return key;
}

export interface AppUserOAuthAuthorizeParams {
  gatewayBaseUrl: string;
  connectorId: string;
  appUserId: string;
  clientAPIKey: string;
  returnUrl: string;
  credentialsConfiguration?: Record<string, unknown>;
}

export async function authorizeAppUserOAuth(params: AppUserOAuthAuthorizeParams) {
  const response = await fetch(`${params.gatewayBaseUrl}/api/v1/app-users/oauth2/authorize`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${requireWorkspaceKey()}`,
      "Content-Type": "application/json",
      "X-Client-Api-Key": params.clientAPIKey,
    },
    body: JSON.stringify({
      connector_id: params.connectorId,
      app_user_id: params.appUserId,
      return_url: params.returnUrl,
      credentials_configuration: params.credentialsConfiguration,
    }),
  });

  const text = await response.text();
  if (!response.ok) throw new Error(`Microsoft authorization could not start (${response.status}): ${text}`);
  const body = text ? JSON.parse(text) as { authorization_url?: string } : {};
  if (!body.authorization_url) throw new Error("Microsoft authorization response was incomplete.");
  return { authorizationUrl: body.authorization_url };
}

export async function exchangeAppUserOAuthCode(gatewayBaseUrl: string, code: string) {
  const response = await fetch(`${gatewayBaseUrl}/api/v1/app-users/oauth2/exchange`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${requireWorkspaceKey()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ code }),
  });

  const text = await response.text();
  if (!response.ok) throw new Error(`Microsoft authorization could not be completed (${response.status}): ${text}`);
  const body = text ? JSON.parse(text) as { api_key?: string; connector_id?: string } : {};
  if (!body.api_key || body.connector_id !== "microsoft_excel") {
    throw new Error("Microsoft authorization returned an unexpected connection.");
  }
  return { connectionAPIKey: body.api_key };
}

export interface CallAsAppUserParams {
  gatewayBaseUrl: string;
  connectionAPIKey: string;
  connectorId: string;
  path: string;
  init?: RequestInit;
  requiredScopes?: string[];
}

export async function callAsAppUser(params: CallAsAppUserParams): Promise<Response> {
  const normalizedPath = params.path.startsWith("/") ? params.path : `/${params.path}`;
  const headers = new Headers(params.init?.headers);
  headers.set("Authorization", `Bearer ${requireWorkspaceKey()}`);
  headers.set("X-Connection-Api-Key", params.connectionAPIKey);
  if (params.requiredScopes?.length) {
    headers.set("X-Lovable-Required-Scopes", params.requiredScopes.join(" "));
  }
  return fetch(`${params.gatewayBaseUrl}/${params.connectorId}${normalizedPath}`, {
    ...params.init,
    headers,
  });
}

export async function appUserReconnectRequired(response: Response): Promise<boolean> {
  if (response.status !== 401) return false;
  const body = await response.clone().json().catch(() => null) as { type?: unknown } | null;
  return typeof body?.type === "string" && body.type.startsWith("credential_");
}
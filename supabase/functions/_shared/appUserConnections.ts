import { createServiceClient } from "./appUserAuth.ts";
import { decryptConnectionKey, encryptConnectionKey } from "./connectionKeyCrypto.ts";

export interface StoredAppUserConnection {
  connectionAPIKey: string;
  reconnectRequired: boolean;
}

export async function saveConnectionKeyForUser(
  userId: string,
  connectorId: string,
  connectionAPIKey: string,
) {
  const { error } = await createServiceClient()
    .from("app_user_connections")
    .upsert({
      user_id: userId,
      connector_id: connectorId,
      connection_key_ciphertext: await encryptConnectionKey(connectionAPIKey),
      reconnect_required: false,
      updated_at: new Date().toISOString(),
    }, { onConflict: "user_id,connector_id" });
  if (error) throw error;
}

export async function getConnectionForUser(
  userId: string,
  connectorId: string,
): Promise<StoredAppUserConnection | null> {
  const { data, error } = await createServiceClient()
    .from("app_user_connections")
    .select("connection_key_ciphertext,reconnect_required")
    .eq("user_id", userId)
    .eq("connector_id", connectorId)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;

  return {
    connectionAPIKey: await decryptConnectionKey(data.connection_key_ciphertext),
    reconnectRequired: Boolean(data.reconnect_required),
  };
}

export async function setReconnectRequired(userId: string, connectorId: string) {
  const { error } = await createServiceClient()
    .from("app_user_connections")
    .update({ reconnect_required: true, updated_at: new Date().toISOString() })
    .eq("user_id", userId)
    .eq("connector_id", connectorId);
  if (error) throw error;
}
async function getEncryptionKey(): Promise<CryptoKey> {
  const encoded = Deno.env.get("APP_USER_CONNECTION_KEY_SECRET");
  if (!encoded) throw new Error("Microsoft account storage is not configured yet.");

  const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
  if (bytes.length !== 32) throw new Error("Microsoft account storage key is invalid.");
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptConnectionKey(value: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipherText = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await getEncryptionKey(), new TextEncoder().encode(value)),
  );
  const packed = new Uint8Array(iv.length + cipherText.length);
  packed.set(iv);
  packed.set(cipherText, iv.length);
  return btoa(String.fromCharCode(...packed));
}

export async function decryptConnectionKey(stored: string): Promise<string> {
  const packed = Uint8Array.from(atob(stored), (character) => character.charCodeAt(0));
  if (packed.length <= 12) throw new Error("Stored Microsoft account connection is invalid.");
  const iv = packed.subarray(0, 12);
  const cipherText = packed.subarray(12);
  const plainText = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await getEncryptionKey(), cipherText);
  return new TextDecoder().decode(plainText);
}
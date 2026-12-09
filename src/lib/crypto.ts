export interface RoomCrypto {
  roomTag: string;
  aesKey: CryptoKey;
}

interface EncryptedEnvelope {
  v: 1;
  iv: string;
  ct: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function sha256(text: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest('SHA-256', encoder.encode(text));
}

/**
 * Derives a non-reversible public Nostr relay tag and a 256-bit AES-GCM key from the secret URL code.
 */
export async function deriveRoomCrypto(roomCode: string): Promise<RoomCrypto> {
  const [tagDigest, keyDigest] = await Promise.all([
    sha256(`standup-nostr-tag-v1:${roomCode}`),
    sha256(`standup-nostr-aes-v1:${roomCode}`),
  ]);

  const roomTag = bytesToHex(new Uint8Array(tagDigest)).slice(0, 32);
  const aesKey = await crypto.subtle.importKey(
    'raw',
    keyDigest,
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt'],
  );

  return { roomTag, aesKey };
}

/**
 * Encrypts binary bytes with a fresh 96-bit random IV using AES-GCM.
 */
export async function encryptBytes(aesKey: CryptoKey, plaintext: Uint8Array): Promise<string> {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    aesKey,
    plaintext as BufferSource,
  );

  const envelope: EncryptedEnvelope = {
    v: 1,
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(ciphertext)),
  };
  return JSON.stringify(envelope);
}

/**
 * Decrypts an AES-GCM envelope back to raw bytes, returning null on invalid or tampered payloads.
 */
export async function decryptBytes(aesKey: CryptoKey, encoded: string): Promise<Uint8Array | null> {
  try {
    const parsed = JSON.parse(encoded) as Partial<EncryptedEnvelope>;
    if (parsed.v !== 1 || typeof parsed.iv !== 'string' || typeof parsed.ct !== 'string') {
      return null;
    }

    const iv = base64ToBytes(parsed.iv);
    const ct = base64ToBytes(parsed.ct);
    const plainBuffer = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      aesKey,
      ct as BufferSource,
    );
    return new Uint8Array(plainBuffer);
  } catch {
    return null;
  }
}

export async function encryptJson(aesKey: CryptoKey, value: unknown): Promise<string> {
  return encryptBytes(aesKey, encoder.encode(JSON.stringify(value)));
}

export async function decryptJson<T>(aesKey: CryptoKey, encoded: string): Promise<T | null> {
  const bytes = await decryptBytes(aesKey, encoded);
  if (!bytes) {
    return null;
  }
  try {
    return JSON.parse(decoder.decode(bytes)) as T;
  } catch {
    return null;
  }
}

const ROOM_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz';

/**
 * Generates an unambiguous 12-character secret room code formatted as `xxxx-xxxx-xxxx`.
 */
export function generateRoomCode(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let chars = '';
  for (let i = 0; i < bytes.length; i++) {
    chars += ROOM_ALPHABET[bytes[i] % ROOM_ALPHABET.length];
  }
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

/**
 * Normalizes a hash or user-entered room code; returns null if empty or too short.
 */
export function normalizeRoomCode(raw: string): string | null {
  const cleaned = raw
    .trim()
    .replace(/^#/, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '');

  if (cleaned.length < 4) {
    return null;
  }
  return cleaned;
}

/**
 * Reads the secret room code from `window.location.hash` or initializes a new one.
 */
export function getOrInitRoomCodeFromHash(): string {
  const parsed = normalizeRoomCode(window.location.hash);
  if (parsed) {
    if (window.location.hash !== `#${parsed}`) {
      window.history.replaceState(null, '', `#${parsed}`);
    }
    return parsed;
  }

  const created = generateRoomCode();
  window.history.replaceState(null, '', `#${created}`);
  return created;
}

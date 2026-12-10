const ROOM_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz';
const LAST_ROOM_STORAGE_KEY = 'standup:lastRoomCode';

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
 * Persists the most recently visited room code so reopening the app next day
 * restores the user's room and locally cached IndexedDB topics automatically.
 */
export function rememberRoomCode(roomCode: string): void {
  try {
    window.localStorage.setItem(LAST_ROOM_STORAGE_KEY, roomCode);
  } catch {
    // Ignore storage failures in private browsing.
  }
}

function readRememberedRoomCode(): string | null {
  try {
    const raw = window.localStorage.getItem(LAST_ROOM_STORAGE_KEY);
    return raw ? normalizeRoomCode(raw) : null;
  } catch {
    return null;
  }
}

/**
 * Reads the secret room code from `window.location.hash`, falls back to the
 * last visited room stored in localStorage, or initializes a fresh room code.
 */
export function getOrInitRoomCodeFromHash(): string {
  const parsed = normalizeRoomCode(window.location.hash);
  if (parsed) {
    if (window.location.hash !== `#${parsed}`) {
      window.history.replaceState(null, '', `#${parsed}`);
    }
    rememberRoomCode(parsed);
    return parsed;
  }

  const remembered = readRememberedRoomCode();
  if (remembered) {
    window.history.replaceState(null, '', `#${remembered}`);
    return remembered;
  }

  const created = generateRoomCode();
  window.history.replaceState(null, '', `#${created}`);
  rememberRoomCode(created);
  return created;
}

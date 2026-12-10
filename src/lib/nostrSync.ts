import * as Y from 'yjs';
import { IndexeddbPersistence } from 'y-indexeddb';
import {
  SimplePool,
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  utils,
  verifyEvent,
  type Event as NostrEvent,
} from 'nostr-tools';
import {
  base64ToBytes,
  bytesToBase64,
  decryptBytes,
  decryptJson,
  deriveRoomCrypto,
  encryptBytes,
  encryptJson,
  type RoomCrypto,
} from './crypto';

export const DEFAULT_RELAYS = [
  'wss://relay.damus.io',
  'wss://nos.lol',
  'wss://relay.primal.net',
  'wss://nostr.mom',
  'wss://relay.snort.social',
];

const KIND_EPHEMERAL_LIVE = 20078;
const KIND_APP_SNAPSHOT = 30078;
const SESSION_SK_KEY = 'standup:nostrSk';
const PEER_TTL_MS = 45_000;
const HEARTBEAT_MS = 15_000;
const SNAPSHOT_DEBOUNCE_MS = 1_200;
const MAX_SEEN_EVENT_IDS = 2_000;

export interface PeerInfo {
  clientId: string;
  name: string;
  isSelf: boolean;
  lastSeen: number;
}

export interface RelayStatusSummary {
  connected: number;
  total: number;
  relays: Array<{ url: string; connected: boolean }>;
}

export interface RtcSignalEnvelope {
  from: string;
  to: string;
  payload: unknown;
}

type EphemeralMessage =
  | { type: 'yjs'; senderId: string; b64: string }
  | { type: 'presence'; clientId: string; name: string; leaving?: boolean; wantSync?: boolean }
  | { type: 'rtc-signal'; from: string; to: string; payload: unknown };

export interface SessionIdentity {
  secretKey: Uint8Array;
  publicKey: string;
}

/**
 * Generates or loads a per-tab ephemeral Nostr keypair stored in sessionStorage.
 * Keeping this per-tab allows two browser tabs on one machine to behave as equal distinct peers.
 */
export function getOrCreateSessionIdentity(): SessionIdentity {
  try {
    const existingHex = window.sessionStorage.getItem(SESSION_SK_KEY);
    if (existingHex && /^[0-9a-f]{64}$/i.test(existingHex)) {
      const secretKey = utils.hexToBytes(existingHex);
      return { secretKey, publicKey: getPublicKey(secretKey) };
    }
  } catch {
    // Fallback to in-memory key if sessionStorage is restricted.
  }

  const secretKey = generateSecretKey();
  const publicKey = getPublicKey(secretKey);
  try {
    window.sessionStorage.setItem(SESSION_SK_KEY, utils.bytesToHex(secretKey));
  } catch {
    // Ignore storage errors in strict contexts.
  }
  return { secretKey, publicKey };
}

export interface RoomConnection {
  clientId: string;
  updateName: (name: string) => void;
  sendRtcSignal: (to: string, payload: unknown) => void;
  disconnect: () => void;
}

export function connectNostrRoom(params: {
  ydoc: Y.Doc;
  roomCode: string;
  initialName: string;
  relays?: string[];
  enableNostr?: boolean;
  onPeersChange: (peers: PeerInfo[]) => void;
  onRelayStatusChange: (status: RelayStatusSummary) => void;
  onRtcSignal?: (envelope: RtcSignalEnvelope) => void;
}): RoomConnection {
  const enableNostr = params.enableNostr ?? true;
  const relays = enableNostr ? (params.relays ?? DEFAULT_RELAYS) : [];
  const identity = getOrCreateSessionIdentity();
  let currentName = params.initialName.trim() || 'Anonymous';
  let disposed = false;

  const peerMap = new Map<string, { name: string; lastSeen: number }>();
  const seenEventIds = new Set<string>();
  const rememberEventId = (id: string) => {
    seenEventIds.add(id);
    if (seenEventIds.size > MAX_SEEN_EVENT_IDS) {
      const oldest = seenEventIds.values().next().value;
      if (oldest !== undefined) {
        seenEventIds.delete(oldest);
      }
    }
  };
  const relayConnected = new Map<string, boolean>(relays.map((url) => [url, false]));

  let roomCrypto: RoomCrypto | null = null;
  let idb: IndexeddbPersistence | null = null;
  let channel: BroadcastChannel | null = null;
  let snapshotTimer: number | null = null;
  let heartbeatTimer: number | null = null;
  let subCloser: { close: (reason?: string) => void } | null = null;
  let lastSnapshotSec = 0;

  const pool = enableNostr ? new SimplePool({ enablePing: true, enableReconnect: true }) : null;
  if (pool) {
    pool.verifyEvent = (evt) => verifyEvent(evt);
  }

  const emitRelayStatus = () => {
    if (!pool || relays.length === 0) {
      params.onRelayStatusChange({ connected: 0, total: 0, relays: [] });
      return;
    }
    const statusMap = pool.listConnectionStatus();
    for (const url of relays) {
      const normalized = utils.normalizeURL(url);
      relayConnected.set(url, Boolean(statusMap.get(normalized)));
    }
    const list = relays.map((url) => ({ url, connected: Boolean(relayConnected.get(url)) }));
    params.onRelayStatusChange({
      connected: list.filter((item) => item.connected).length,
      total: list.length,
      relays: list,
    });
  };

  if (pool) {
    pool.onRelayConnectionSuccess = (url) => {
      for (const relayUrl of relays) {
        if (utils.normalizeURL(relayUrl) === url) {
          relayConnected.set(relayUrl, true);
        }
      }
      emitRelayStatus();
    };

    pool.onRelayConnectionFailure = (url) => {
      for (const relayUrl of relays) {
        if (utils.normalizeURL(relayUrl) === url) {
          relayConnected.set(relayUrl, false);
        }
      }
      emitRelayStatus();
    };
  }

  const emitPeers = () => {
    const now = Date.now();
    const list: PeerInfo[] = [
      {
        clientId: identity.publicKey,
        name: currentName,
        isSelf: true,
        lastSeen: now,
      },
    ];

    for (const [clientId, entry] of peerMap.entries()) {
      if (clientId === identity.publicKey) continue;
      if (now - entry.lastSeen > PEER_TTL_MS) {
        peerMap.delete(clientId);
        continue;
      }
      list.push({
        clientId,
        name: entry.name,
        isSelf: false,
        lastSeen: entry.lastSeen,
      });
    }

    list.sort((a, b) => (a.isSelf === b.isSelf ? a.name.localeCompare(b.name) : a.isSelf ? -1 : 1));
    params.onPeersChange(list);
  };

  const publishRawEphemeral = async (msg: EphemeralMessage) => {
    if (disposed || !roomCrypto) return;
    try {
      channel?.postMessage(msg);
    } catch {
      // Ignore closed BroadcastChannel.
    }

    if (!pool || relays.length === 0) return;

    try {
      const content = await encryptJson(roomCrypto.aesKey, msg);
      if (disposed) return;
      const evt = finalizeEvent(
        {
          kind: KIND_EPHEMERAL_LIVE,
          created_at: Math.floor(Date.now() / 1000),
          tags: [['t', roomCrypto.roomTag]],
          content,
        },
        identity.secretKey,
      );
      rememberEventId(evt.id);
      void Promise.allSettled(pool.publish(relays, evt));
    } catch {
      // Relay failures are tolerated; other connected relays or BroadcastChannel remain active.
    }
  };

  const publishFullStateLive = () => {
    const encoded = bytesToBase64(Y.encodeStateAsUpdate(params.ydoc));
    void publishRawEphemeral({
      type: 'yjs',
      senderId: identity.publicKey,
      b64: encoded,
    });
  };

  const publishPersistentSnapshot = async () => {
    if (disposed || !roomCrypto || !pool || relays.length === 0) return;
    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec <= lastSnapshotSec) {
      // Wait just past the second boundary so replaceable NIP-78 snapshots strictly advance without drifting far ahead.
      snapshotTimer = window.setTimeout(() => {
        void publishPersistentSnapshot();
      }, 1_050);
      return;
    }

    lastSnapshotSec = nowSec;
    try {
      const stateBytes = Y.encodeStateAsUpdate(params.ydoc);
      const content = await encryptBytes(roomCrypto.aesKey, stateBytes);
      if (disposed) return;
      const expiresAt = nowSec + 7 * 86_400;
      const evt = finalizeEvent(
        {
          kind: KIND_APP_SNAPSHOT,
          created_at: nowSec,
          tags: [
            ['d', `standup-state-${roomCrypto.roomTag}`],
            ['t', roomCrypto.roomTag],
            ['expiration', String(expiresAt)],
          ],
          content,
        },
        identity.secretKey,
      );
      rememberEventId(evt.id);
      void Promise.allSettled(pool.publish(relays, evt));
    } catch {
      // Tolerated if offline.
    }
  };

  const scheduleSnapshot = () => {
    if (disposed) return;
    if (snapshotTimer !== null) {
      window.clearTimeout(snapshotTimer);
    }
    snapshotTimer = window.setTimeout(() => {
      snapshotTimer = null;
      void publishPersistentSnapshot();
    }, SNAPSHOT_DEBOUNCE_MS);
  };

  const handleEphemeralMessage = (msg: EphemeralMessage) => {
    if (disposed) return;
    if (msg.type === 'yjs') {
      if (msg.senderId === identity.publicKey) return;
      try {
        const update = base64ToBytes(msg.b64);
        Y.applyUpdate(params.ydoc, update, 'remote');
      } catch {
        // Ignore malformed delta.
      }
      return;
    }

    if (msg.type === 'presence') {
      if (msg.clientId === identity.publicKey) return;
      if (msg.leaving) {
        peerMap.delete(msg.clientId);
        emitPeers();
        return;
      }
      peerMap.set(msg.clientId, {
        name: msg.name.trim() || 'Anonymous',
        lastSeen: Date.now(),
      });
      emitPeers();
      if (msg.wantSync) {
        publishFullStateLive();
        void publishRawEphemeral({
          type: 'presence',
          clientId: identity.publicKey,
          name: currentName,
        });
      }
      return;
    }

    if (msg.type === 'rtc-signal') {
      if (msg.to !== identity.publicKey || msg.from === identity.publicKey) return;
      params.onRtcSignal?.({
        from: msg.from,
        to: msg.to,
        payload: msg.payload,
      });
    }
  };

  const handleNostrEvent = async (evt: NostrEvent) => {
    if (disposed || !roomCrypto) return;
    if (seenEventIds.has(evt.id)) return;
    rememberEventId(evt.id);

    if (evt.kind === KIND_APP_SNAPSHOT) {
      const stateBytes = await decryptBytes(roomCrypto.aesKey, evt.content);
      if (stateBytes && !disposed) {
        Y.applyUpdate(params.ydoc, stateBytes, 'remote');
      }
      return;
    }

    if (evt.kind === KIND_EPHEMERAL_LIVE) {
      const msg = await decryptJson<EphemeralMessage>(roomCrypto.aesKey, evt.content);
      if (msg && !disposed) {
        handleEphemeralMessage(msg);
      }
    }
  };

  const saveLocalCache = () => {
    if (disposed || !roomCrypto) return;
    try {
      const encoded = bytesToBase64(Y.encodeStateAsUpdate(params.ydoc));
      window.localStorage.setItem(`standup:cache:${roomCrypto.roomTag}`, encoded);
    } catch {
      // Ignore storage quota or private-browsing failures.
    }
  };

  const onYDocUpdate = (update: Uint8Array, origin: unknown) => {
    if (disposed) return;
    if (origin !== 'local-cache') {
      saveLocalCache();
    }
    if (origin === 'remote' || origin === idb || origin === 'local-cache') {
      return;
    }
    void publishRawEphemeral({
      type: 'yjs',
      senderId: identity.publicKey,
      b64: bytesToBase64(update),
    });
    scheduleSnapshot();
  };

  params.ydoc.on('update', onYDocUpdate);
  emitPeers();
  emitRelayStatus();

  const onUnload = () => {
    saveLocalCache();
    void publishRawEphemeral({
      type: 'presence',
      clientId: identity.publicKey,
      name: currentName,
      leaving: true,
    });
  };
  window.addEventListener('beforeunload', onUnload);

  void deriveRoomCrypto(params.roomCode).then((derived) => {
    if (disposed) return;
    roomCrypto = derived;

    // Immediately restore synchronous localStorage cache so topics added solo/offline
    // survive immediate browser closes and are ready the next day.
    try {
      const cached = window.localStorage.getItem(`standup:cache:${derived.roomTag}`);
      if (cached) {
        Y.applyUpdate(params.ydoc, base64ToBytes(cached), 'local-cache');
      }
    } catch {
      // Ignore malformed cache or restricted storage.
    }

    if (typeof indexedDB !== 'undefined') {
      try {
        idb = new IndexeddbPersistence(`standup-nostr-v1-${derived.roomTag}`, params.ydoc);
        const maybeDb = (idb as unknown as { _db?: Promise<unknown> })._db;
        void maybeDb?.catch(() => {});
        idb.once('synced', () => {
          if (!disposed && params.ydoc.getMap('topics').size > 0) {
            saveLocalCache();
            publishFullStateLive();
            scheduleSnapshot();
          }
        });
      } catch {
        // IndexedDB unavailable in private/test environments.
      }
    }

    if (params.ydoc.getMap('topics').size > 0) {
      publishFullStateLive();
      scheduleSnapshot();
    }

    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(`standup-nostr-v1-${derived.roomTag}`);
      channel.onmessage = (event) => {
        handleEphemeralMessage(event.data as EphemeralMessage);
      };
    }

    if (pool && relays.length > 0) {
      const nowSec = Math.floor(Date.now() / 1000);
      const snapshotFilter = {
        kinds: [KIND_APP_SNAPSHOT],
        '#t': [derived.roomTag],
        since: nowSec - 7 * 86_400,
      };
      const liveFilter = {
        kinds: [KIND_EPHEMERAL_LIVE],
        '#t': [derived.roomTag],
        since: nowSec - 30,
      };

      const requests = relays.flatMap((url) => [
        { url, filter: snapshotFilter },
        { url, filter: liveFilter },
      ]);

      subCloser = pool.subscribeMap(requests, {
        alreadyHaveEvent: (id) => seenEventIds.has(id),
        onevent: (evt) => {
          void handleNostrEvent(evt);
        },
        oneose: () => {
          emitRelayStatus();
        },
        onclose: () => {
          emitRelayStatus();
        },
      });
    }

    void publishRawEphemeral({
      type: 'presence',
      clientId: identity.publicKey,
      name: currentName,
      wantSync: true,
    });

    heartbeatTimer = window.setInterval(() => {
      emitPeers();
      emitRelayStatus();
      void publishRawEphemeral({
        type: 'presence',
        clientId: identity.publicKey,
        name: currentName,
      });
    }, HEARTBEAT_MS);
  });

  return {
    clientId: identity.publicKey,
    updateName(nextName: string) {
      const normalized = nextName.trim() || 'Anonymous';
      if (normalized === currentName) return;
      currentName = normalized;
      emitPeers();
      void publishRawEphemeral({
        type: 'presence',
        clientId: identity.publicKey,
        name: currentName,
      });
    },
    sendRtcSignal(to: string, payload: unknown) {
      void publishRawEphemeral({
        type: 'rtc-signal',
        from: identity.publicKey,
        to,
        payload,
      });
    },
    disconnect() {
      disposed = true;
      window.removeEventListener('beforeunload', onUnload);
      if (snapshotTimer !== null) window.clearTimeout(snapshotTimer);
      if (heartbeatTimer !== null) window.clearInterval(heartbeatTimer);
      params.ydoc.off('update', onYDocUpdate);
      void publishRawEphemeral({
        type: 'presence',
        clientId: identity.publicKey,
        name: currentName,
        leaving: true,
      });
      subCloser?.close();
      channel?.close();
      void idb?.destroy().catch(() => {});
      pool?.destroy();
    },
  };
}

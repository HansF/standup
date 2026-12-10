import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { decryptBytes, decryptJson, deriveRoomCrypto, encryptBytes, encryptJson } from '../crypto';
import { connectNostrRoom } from '../nostrSync';
import { generateRoomCode, normalizeRoomCode } from '../roomCode';
import {
  addTopic,
  clearFinishedTopics,
  endLiveMode,
  formatTeamsRecap,
  getMoveOnThreshold,
  passStickNext,
  passStickTo,
  readStandupSnapshot,
  removeTopic,
  reopenTopic,
  setVideoEnabled,
  skipTopicForLater,
  startLiveMode,
  toggleMoveOnVote,
} from '../standupStore';

function syncDocs(a: Y.Doc, b: Y.Doc) {
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b), 'remote');
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a), 'remote');
}

describe('roomCode', () => {
  it('generates unambiguous xxxx-xxxx-xxxx room codes', () => {
    const first = generateRoomCode();
    const second = generateRoomCode();
    expect(first).toMatch(/^[23456789abcdefghjkmnpqrstuvwxyz]{4}-[23456789abcdefghjkmnpqrstuvwxyz]{4}-[23456789abcdefghjkmnpqrstuvwxyz]{4}$/);
    expect(first).not.toBe(second);
  });

  it('normalizes valid hash codes and rejects empty or short strings', () => {
    expect(normalizeRoomCode('#K9X4-M2P7-V8Q3 ')).toBe('k9x4-m2p7-v8q3');
    expect(normalizeRoomCode('#abc')).toBeNull();
    expect(normalizeRoomCode('')).toBeNull();
  });
});

describe('crypto', () => {
  it('derives non-reversible room tags and encrypts/decrypts only for matching room codes', async () => {
    const code = 'k9x4-m2p7-v8q3';
    const roomA = await deriveRoomCrypto(code);
    const roomB = await deriveRoomCrypto(code);
    const wrongRoom = await deriveRoomCrypto('z9z9-z9z9-z9z9');

    expect(roomA.roomTag).toBe(roomB.roomTag);
    expect(roomA.roomTag).toHaveLength(32);
    expect(roomA.roomTag).not.toContain('k9x4');
    expect(wrongRoom.roomTag).not.toBe(roomA.roomTag);

    const payload = new Uint8Array([1, 2, 3, 42, 99]);
    const encrypted = await encryptBytes(roomA.aesKey, payload);
    expect(encrypted).not.toContain('99');

    const decrypted = await decryptBytes(roomB.aesKey, encrypted);
    expect(decrypted).toEqual(payload);

    const failed = await decryptBytes(wrongRoom.aesKey, encrypted);
    expect(failed).toBeNull();

    const encJson = await encryptJson(roomA.aesKey, { type: 'presence', name: 'Alice' });
    expect(await decryptJson<{ type: string; name: string }>(roomB.aesKey, encJson)).toEqual({
      type: 'presence',
      name: 'Alice',
    });
    expect(await decryptJson(wrongRoom.aesKey, encJson)).toBeNull();
  });
});

describe('standupStore CRDT sync and equal peer voting', () => {
  it('merges concurrent topics across equal peers and prefers online speakers when passing the stick', () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();

    const tA = addTopic(docA, {
      authorName: 'Alice',
      authorClientId: 'peer-a',
      text: 'CI build slowdown',
    });
    const tB = addTopic(docB, {
      authorName: 'Bob',
      authorClientId: 'peer-b',
      text: 'OAuth callback bug',
    });
    expect(tA).not.toBeNull();
    expect(tB).not.toBeNull();

    syncDocs(docA, docB);

    const snapA = readStandupSnapshot(docA);
    const snapB = readStandupSnapshot(docB);
    expect(snapA.queuedTopics.map((t) => t.text)).toEqual(snapB.queuedTopics.map((t) => t.text));
    expect(snapA.queuedTopics).toHaveLength(2);

    // Only Bob is online right now -> starting live mode prioritizes Bob's topic.
    startLiveMode(docA, new Set(['peer-b']));
    syncDocs(docA, docB);

    expect(readStandupSnapshot(docB).session.mode).toBe('live');
    expect(readStandupSnapshot(docB).activeTopic?.id).toBe(tB!.id);

    // Equal peer B passes the talking stick; Alice's topic becomes active.
    passStickNext(docB, new Set(['peer-b']));
    syncDocs(docA, docB);

    const afterPass = readStandupSnapshot(docA);
    expect(afterPass.activeTopic?.id).toBe(tA!.id);
    expect(afterPass.finishedTopics.map((t) => [t.id, t.status])).toEqual([[tB!.id, 'done']]);

    // Passing again completes the queue and returns to prep/queue mode.
    passStickNext(docA, new Set(['peer-a', 'peer-b']));
    syncDocs(docA, docB);
    const completed = readStandupSnapshot(docB);
    expect(completed.session.mode).toBe('queue');
    expect(completed.queuedTopics).toHaveLength(0);
    expect(completed.finishedTopics).toHaveLength(2);
  });

  it('tracks peer wrap-up votes and automatically parks long topics when threshold is met', () => {
    expect(getMoveOnThreshold(1)).toBe(2);
    expect(getMoveOnThreshold(2)).toBe(2);
    expect(getMoveOnThreshold(3)).toBe(2);
    expect(getMoveOnThreshold(4)).toBe(2);
    expect(getMoveOnThreshold(5)).toBe(3);

    const doc1 = new Y.Doc();
    const doc2 = new Y.Doc();
    const doc3 = new Y.Doc();
    const online = new Set(['peer-1', 'peer-2', 'peer-3']);

    const first = addTopic(doc1, {
      authorName: 'Alice',
      authorClientId: 'peer-1',
      text: 'Deep dive into database partitioning',
    })!;
    const second = addTopic(doc2, {
      authorName: 'Bob',
      authorClientId: 'peer-2',
      text: 'Release checklist for Friday',
    })!;

    syncDocs(doc1, doc2);
    syncDocs(doc1, doc3);
    syncDocs(doc2, doc3);

    startLiveMode(doc1, online);
    passStickTo(doc1, first.id);
    syncDocs(doc1, doc2);
    syncDocs(doc1, doc3);

    // Peer 2 votes to wrap up (1/2 needed for 3 peers) -> does not advance yet.
    const v1 = toggleMoveOnVote(doc2, 'peer-2', online);
    expect(v1).toEqual({ parked: false, votesCount: 1, threshold: 2 });
    syncDocs(doc2, doc3);
    expect(readStandupSnapshot(doc3).activeTopic?.id).toBe(first.id);
    expect(readStandupSnapshot(doc3).session.moveOnVotes).toEqual(['peer-2']);

    // Peer 2 can undo their vote before threshold.
    const undo = toggleMoveOnVote(doc2, 'peer-2', online);
    expect(undo).toEqual({ parked: false, votesCount: 0, threshold: 2 });

    // Peer 2 and Peer 3 both vote -> atomically parks topic #1 and passes stick to topic #2.
    toggleMoveOnVote(doc2, 'peer-2', online);
    syncDocs(doc2, doc3);
    const v2 = toggleMoveOnVote(doc3, 'peer-3', online);
    expect(v2).toEqual({ parked: true, votesCount: 0, threshold: 2 });

    syncDocs(doc1, doc3);
    syncDocs(doc2, doc3);

    for (const peerDoc of [doc1, doc2, doc3]) {
      const snap = readStandupSnapshot(peerDoc);
      expect(snap.session.mode).toBe('live');
      expect(snap.activeTopic?.id).toBe(second.id);
      expect(snap.session.moveOnVotes).toEqual([]);
      expect(snap.session.lastNotice?.text).toContain('parked for follow-up');
      expect(snap.finishedTopics).toEqual([
        expect.objectContaining({ id: first.id, status: 'parked' }),
      ]);
    }

    const recap = formatTeamsRecap(
      readStandupSnapshot(doc1).finishedTopics,
      readStandupSnapshot(doc1).queuedTopics,
    );
    expect(recap).toContain('**Parked for follow-up**');
    expect(recap).toContain('Deep dive into database partitioning');
    expect(recap).toContain('**Still in queue**');
    expect(recap).toContain('Release checklist for Friday');
  });

  it('supports skip for later, remove active topic, reopen, pause, and clear finished', () => {
    const doc = new Y.Doc();
    const online = new Set(['peer-1']);
    const t1 = addTopic(doc, { authorName: 'A', authorClientId: 'peer-1', text: 'First' })!;
    const t2 = addTopic(doc, { authorName: 'B', authorClientId: 'peer-1', text: 'Second' })!;

    startLiveMode(doc, online);
    expect(readStandupSnapshot(doc).activeTopic?.id).toBe(t1.id);

    skipTopicForLater(doc, t1.id, online);
    const afterSkip = readStandupSnapshot(doc);
    expect(afterSkip.activeTopic?.id).toBe(t2.id);
    expect(afterSkip.queuedTopics.map((t) => t.id)).toEqual([t2.id, t1.id]);

    // Removing the currently active topic advances stick cleanly.
    removeTopic(doc, t2.id, online);
    expect(readStandupSnapshot(doc).activeTopic?.id).toBe(t1.id);

    // Pausing live mode preserves queued items.
    endLiveMode(doc);
    expect(readStandupSnapshot(doc).session.mode).toBe('queue');
    expect(readStandupSnapshot(doc).queuedTopics).toHaveLength(1);

    // Mark t1 done, reopen it, mark done again, and clear finished.
    passStickTo(doc, t1.id);
    passStickNext(doc, online);
    expect(readStandupSnapshot(doc).finishedTopics).toHaveLength(1);

    reopenTopic(doc, t1.id);
    expect(readStandupSnapshot(doc).queuedTopics).toHaveLength(1);
    expect(readStandupSnapshot(doc).finishedTopics).toHaveLength(0);

    passStickTo(doc, t1.id);
    passStickNext(doc, online);
    clearFinishedTopics(doc);
    expect(readStandupSnapshot(doc).finishedTopics).toHaveLength(0);
  });

  it('defaults videoEnabled to false and syncs toggling on and off across peers', () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();

    expect(readStandupSnapshot(docA).session.videoEnabled).toBe(false);

    setVideoEnabled(docA, true);
    syncDocs(docA, docB);
    expect(readStandupSnapshot(docB).session.videoEnabled).toBe(true);

    setVideoEnabled(docB, false);
    syncDocs(docA, docB);
    expect(readStandupSnapshot(docA).session.videoEnabled).toBe(false);
  });
});

describe('connectNostrRoom local multi-tab BroadcastChannel sync', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    window.sessionStorage.clear();
  });

  it('syncs topics and peer presence across two connected tabs on the same room code', async () => {
    const code = generateRoomCode();
    const docA = new Y.Doc();
    const docB = new Y.Doc();

    let peersA: string[] = [];
    let peersB: string[] = [];

    // Ensure distinct session keys for each tab simulation.
    window.sessionStorage.clear();
    const connA = connectNostrRoom({
      ydoc: docA,
      roomCode: code,
      initialName: 'Alice',
      relays: [],
      onPeersChange: (list) => {
        peersA = list.map((p) => p.name);
      },
      onRelayStatusChange: () => {},
    });
    cleanups.push(() => connA.disconnect());

    window.sessionStorage.clear();
    const connB = connectNostrRoom({
      ydoc: docB,
      roomCode: code,
      initialName: 'Bob',
      relays: [],
      onPeersChange: (list) => {
        peersB = list.map((p) => p.name);
      },
      onRelayStatusChange: () => {},
    });
    cleanups.push(() => connB.disconnect());

    await new Promise((resolve) => setTimeout(resolve, 60));

    addTopic(docA, {
      authorName: 'Alice',
      authorClientId: connA.clientId,
      text: 'Demo new dashboard filters',
    });

    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(readStandupSnapshot(docB).queuedTopics).toHaveLength(1);
    expect(readStandupSnapshot(docB).queuedTopics[0].text).toBe('Demo new dashboard filters');
    expect(peersA).toContain('Bob');
    expect(peersB).toContain('Alice');
  });

  it('runs cleanly without Nostr relays when enableNostr is false', async () => {
    const code = generateRoomCode();
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    let relayTotal = -1;

    window.sessionStorage.clear();
    const connA = connectNostrRoom({
      ydoc: docA,
      roomCode: code,
      initialName: 'Hans',
      enableNostr: false,
      onPeersChange: () => {},
      onRelayStatusChange: (status) => {
        relayTotal = status.total;
      },
    });
    cleanups.push(() => connA.disconnect());

    window.sessionStorage.clear();
    const connB = connectNostrRoom({
      ydoc: docB,
      roomCode: code,
      initialName: 'Maya',
      enableNostr: false,
      onPeersChange: () => {},
      onRelayStatusChange: () => {},
    });
    cleanups.push(() => connB.disconnect());

    await new Promise((resolve) => setTimeout(resolve, 60));

    addTopic(docA, {
      authorName: 'Hans',
      authorClientId: connA.clientId,
      text: 'Offline local standup topic',
    });

    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(relayTotal).toBe(0);
    expect(readStandupSnapshot(docB).queuedTopics).toHaveLength(1);
    expect(readStandupSnapshot(docB).queuedTopics[0].text).toBe('Offline local standup topic');
  });

  it('persists solo topics across browser close/reopen via localStorage cache', async () => {
    const memoryStore = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => memoryStore.get(key) ?? null,
      setItem: (key: string, value: string) => {
        memoryStore.set(key, value);
      },
      removeItem: (key: string) => {
        memoryStore.delete(key);
      },
      clear: () => {
        memoryStore.clear();
      },
    };
    const originalDesc = Object.getOwnPropertyDescriptor(window, 'localStorage');
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: fakeStorage,
    });
    cleanups.push(() => {
      if (originalDesc) {
        Object.defineProperty(window, 'localStorage', originalDesc);
      }
    });

    const code = generateRoomCode();
    const doc1 = new Y.Doc();

    const conn1 = connectNostrRoom({
      ydoc: doc1,
      roomCode: code,
      initialName: 'Hans',
      enableNostr: false,
      onPeersChange: () => {},
      onRelayStatusChange: () => {},
    });

    await new Promise((resolve) => setTimeout(resolve, 60));

    addTopic(doc1, {
      authorName: 'Hans',
      authorClientId: conn1.clientId,
      text: 'Remember to demo new mobile bar tomorrow',
    });

    // Simulate closing the browser immediately.
    conn1.disconnect();
    doc1.destroy();

    // Reopen next day in a brand-new Y.Doc for the same room.
    const doc2 = new Y.Doc();
    const conn2 = connectNostrRoom({
      ydoc: doc2,
      roomCode: code,
      initialName: 'Hans',
      enableNostr: false,
      onPeersChange: () => {},
      onRelayStatusChange: () => {},
    });
    cleanups.push(() => conn2.disconnect());

    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(readStandupSnapshot(doc2).queuedTopics.map((t) => t.text)).toEqual([
      'Remember to demo new mobile bar tomorrow',
    ]);
  });
});

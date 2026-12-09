import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Y from 'yjs';
import {
  DEFAULT_RELAYS,
  connectNostrRoom,
  getOrCreateSessionIdentity,
  type PeerInfo,
  type RelayStatusSummary,
  type RoomConnection,
  type RtcSignalEnvelope,
} from './nostrSync';
import type { RtcMeshSnapshot, createRtcMesh } from './rtcMesh';
import {
  addTopic,
  clearFinishedTopics,
  endLiveMode,
  passStickNext,
  passStickTo,
  readStandupSnapshot,
  removeTopic,
  reopenTopic,
  setVideoEnabled,
  skipTopicForLater,
  startLiveMode,
  toggleMoveOnVote,
  type StandupSnapshot,
} from './standupStore';

const EMPTY_MEDIA_SNAPSHOT: RtcMeshSnapshot = {
  local: {
    micEnabled: false,
    camEnabled: false,
    screenEnabled: false,
    blurEnabled: false,
    blurLoading: false,
    cameraStream: null,
    screenStream: null,
  },
  remotePeers: [],
};

const MAX_PENDING_SIGNALS = 64;

export function useStandupRoom(roomCode: string, userName: string) {
  const identity = useMemo(() => getOrCreateSessionIdentity(), []);
  const docRef = useRef<Y.Doc | null>(null);
  const connRef = useRef<RoomConnection | null>(null);
  const meshRef = useRef<ReturnType<typeof createRtcMesh> | null>(null);
  const peersRef = useRef<PeerInfo[]>([]);
  const pendingSignalsRef = useRef<RtcSignalEnvelope[]>([]);
  const videoEnabledRef = useRef(false);

  const [snapshot, setSnapshot] = useState<StandupSnapshot>(() =>
    readStandupSnapshot(new Y.Doc()),
  );
  const [peers, setPeers] = useState<PeerInfo[]>([
    {
      clientId: identity.publicKey,
      name: userName.trim() || 'Anonymous',
      isSelf: true,
      lastSeen: Date.now(),
    },
  ]);
  const [relayStatus, setRelayStatus] = useState<RelayStatusSummary>(() => ({
    connected: 0,
    total: DEFAULT_RELAYS.length,
    relays: DEFAULT_RELAYS.map((url) => ({ url, connected: false })),
  }));
  const [mediaSnapshot, setMediaSnapshot] = useState<RtcMeshSnapshot>(EMPTY_MEDIA_SNAPSHOT);
  const [mediaError, setMediaError] = useState<string | null>(null);

  videoEnabledRef.current = snapshot.session.videoEnabled;

  useEffect(() => {
    const doc = new Y.Doc();
    docRef.current = doc;
    pendingSignalsRef.current = [];
    setMediaSnapshot(EMPTY_MEDIA_SNAPSHOT);
    setMediaError(null);

    const refresh = () => {
      setSnapshot(readStandupSnapshot(doc));
    };
    refresh();
    doc.on('update', refresh);

    const conn = connectNostrRoom({
      ydoc: doc,
      roomCode,
      initialName: userName,
      onPeersChange: (list) => {
        peersRef.current = list;
        setPeers(list);
        meshRef.current?.syncOnlinePeers(list.map((p) => p.clientId));
      },
      onRelayStatusChange: setRelayStatus,
      onRtcSignal: (envelope) => {
        if (meshRef.current) {
          void meshRef.current.handleSignal(envelope.from, envelope.payload);
          return;
        }
        if (videoEnabledRef.current) {
          const queue = pendingSignalsRef.current;
          queue.push(envelope);
          if (queue.length > MAX_PENDING_SIGNALS) {
            queue.shift();
          }
        }
      },
    });
    connRef.current = conn;

    return () => {
      doc.off('update', refresh);
      pendingSignalsRef.current = [];
      conn.disconnect();
      connRef.current = null;
      doc.destroy();
      docRef.current = null;
    };
    // Intentionally reconnect only when roomCode changes; userName updates go via conn.updateName.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomCode]);

  useEffect(() => {
    if (!snapshot.session.videoEnabled) {
      pendingSignalsRef.current = [];
      setMediaSnapshot(EMPTY_MEDIA_SNAPSHOT);
      setMediaError(null);
      return;
    }

    let cancelled = false;
    let mesh: ReturnType<typeof createRtcMesh> | null = null;

    void import('./rtcMesh').then(({ createRtcMesh: initRtcMesh }) => {
      if (cancelled) return;
      mesh = initRtcMesh({
        localClientId: identity.publicKey,
        sendSignal: (to, payload) => {
          connRef.current?.sendRtcSignal(to, payload);
        },
        onStateChange: setMediaSnapshot,
        onError: setMediaError,
      });
      meshRef.current = mesh;
      mesh.syncOnlinePeers(peersRef.current.map((p) => p.clientId));

      const buffered = pendingSignalsRef.current.splice(0);
      for (const envelope of buffered) {
        void mesh.handleSignal(envelope.from, envelope.payload);
      }
    });

    return () => {
      cancelled = true;
      pendingSignalsRef.current = [];
      mesh?.destroy();
      meshRef.current = null;
      setMediaSnapshot(EMPTY_MEDIA_SNAPSHOT);
      setMediaError(null);
    };
  }, [roomCode, snapshot.session.videoEnabled, identity.publicKey]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      connRef.current?.updateName(userName);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [userName]);

  const onlineClientIds = useMemo(
    () => new Set(peers.map((peer) => peer.clientId)),
    [peers],
  );

  const onlineNames = useMemo(
    () => new Set(peers.map((peer) => peer.name.trim().toLowerCase())),
    [peers],
  );

  const isSpeakerOnline = useCallback(
    (authorClientId: string, authorName: string) =>
      onlineClientIds.has(authorClientId) || onlineNames.has(authorName.trim().toLowerCase()),
    [onlineClientIds, onlineNames],
  );

  const actions = useMemo(
    () => ({
      addTopic: (authorName: string, text: string) => {
        if (!docRef.current) return null;
        return addTopic(docRef.current, {
          authorName,
          authorClientId: identity.publicKey,
          text,
        });
      },
      removeTopic: (topicId: string) => {
        if (!docRef.current) return;
        removeTopic(docRef.current, topicId, onlineClientIds);
      },
      startLiveMode: () => {
        if (!docRef.current) return;
        startLiveMode(docRef.current, onlineClientIds);
      },
      endLiveMode: () => {
        if (!docRef.current) return;
        endLiveMode(docRef.current);
      },
      passStickNext: () => {
        if (!docRef.current) return;
        passStickNext(docRef.current, onlineClientIds);
      },
      passStickTo: (topicId: string) => {
        if (!docRef.current) return;
        passStickTo(docRef.current, topicId);
      },
      skipTopicForLater: (topicId: string) => {
        if (!docRef.current) return;
        skipTopicForLater(docRef.current, topicId, onlineClientIds);
      },
      toggleMoveOnVote: () => {
        if (!docRef.current) return;
        toggleMoveOnVote(docRef.current, identity.publicKey, onlineClientIds);
      },
      reopenTopic: (topicId: string) => {
        if (!docRef.current) return;
        reopenTopic(docRef.current, topicId);
      },
      clearFinishedTopics: () => {
        if (!docRef.current) return;
        clearFinishedTopics(docRef.current);
      },
      setVideoEnabled: (enabled: boolean) => {
        if (!docRef.current) return;
        setVideoEnabled(docRef.current, enabled);
      },
    }),
    [identity.publicKey, onlineClientIds],
  );

  const media = useMemo(
    () => ({
      local: mediaSnapshot.local,
      remotePeers: mediaSnapshot.remotePeers,
      mediaError,
      clearMediaError: () => setMediaError(null),
      toggleMic: () => {
        setMediaError(null);
        return meshRef.current?.toggleMic() ?? Promise.resolve();
      },
      toggleCamera: () => {
        setMediaError(null);
        return meshRef.current?.toggleCamera() ?? Promise.resolve();
      },
      toggleBlur: () => {
        setMediaError(null);
        return meshRef.current?.toggleBlur() ?? Promise.resolve();
      },
      toggleScreenShare: () => {
        setMediaError(null);
        return meshRef.current?.toggleScreenShare() ?? Promise.resolve();
      },
      stopAllMedia: () => {
        meshRef.current?.stopAllMedia();
      },
    }),
    [mediaSnapshot, mediaError],
  );

  return {
    clientId: identity.publicKey,
    snapshot,
    peers,
    onlineClientIds,
    relayStatus,
    isSpeakerOnline,
    actions,
    media,
  };
}

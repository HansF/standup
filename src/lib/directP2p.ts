import * as Y from 'yjs';
import { base64ToBytes, bytesToBase64 } from './crypto';
import type { PeerInfo } from './nostrSync';

const CODE_PREFIX = 'standup-p2p:';
const ICE_GATHER_TIMEOUT_MS = 1_500;

interface HandshakePayload {
  v: 1;
  t: 'offer' | 'answer';
  sdp: string;
  id: string;
  name: string;
}

type DirectWireMessage =
  | { type: 'yjs'; senderId: string; b64: string }
  | { type: 'presence'; clientId: string; name: string; leaving?: boolean };

export interface DirectPeerSummary {
  peerId: string;
  name: string;
  state: 'connecting' | 'connected';
}

export interface DirectP2pControls {
  createOffer: () => Promise<{ inviteId: string; offerCode: string }>;
  acceptOffer: (offerCode: string) => Promise<{ peerId: string; answerCode: string }>;
  acceptAnswer: (inviteId: string, answerCode: string) => Promise<void>;
  cancelInvite: (inviteId: string) => void;
  disconnectPeer: (peerId: string) => void;
  updateName: (name: string) => void;
  destroy: () => void;
}

interface DataChannelLike {
  readyState: string;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  send: (data: string) => void;
  close: () => void;
}

interface DirectPeerConnectionLike {
  iceGatheringState: RTCIceGatheringState;
  connectionState: RTCPeerConnectionState;
  localDescription: RTCSessionDescriptionInit | null;
  onicegatheringstatechange: (() => void) | null;
  onicecandidate: ((event: { candidate: RTCIceCandidate | null }) => void) | null;
  onconnectionstatechange: (() => void) | null;
  ondatachannel: ((event: { channel: DataChannelLike }) => void) | null;
  createDataChannel: (label: string) => DataChannelLike;
  createOffer: () => Promise<RTCSessionDescriptionInit>;
  createAnswer: () => Promise<RTCSessionDescriptionInit>;
  setLocalDescription: (desc: RTCSessionDescriptionInit) => Promise<void>;
  setRemoteDescription: (desc: RTCSessionDescriptionInit) => Promise<void>;
  close: () => void;
}

interface DirectPeerEntry {
  id: string;
  peerId: string;
  name: string;
  pc: DirectPeerConnectionLike;
  dc: DataChannelLike | null;
  state: 'connecting' | 'connected';
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeHandshakePayload(payload: HandshakePayload): string {
  const json = JSON.stringify(payload);
  return `${CODE_PREFIX}${bytesToBase64(encoder.encode(json))}`;
}

export function decodeHandshakePayload(raw: string): HandshakePayload | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const b64 = trimmed.startsWith(CODE_PREFIX) ? trimmed.slice(CODE_PREFIX.length).trim() : trimmed;
  try {
    const parsed = JSON.parse(decoder.decode(base64ToBytes(b64))) as Partial<HandshakePayload>;
    if (
      parsed.v !== 1 ||
      (parsed.t !== 'offer' && parsed.t !== 'answer') ||
      typeof parsed.sdp !== 'string' ||
      !parsed.sdp.includes('v=0') ||
      typeof parsed.id !== 'string' ||
      !parsed.id ||
      typeof parsed.name !== 'string'
    ) {
      return null;
    }
    return {
      v: 1,
      t: parsed.t,
      sdp: parsed.sdp,
      id: parsed.id,
      name: parsed.name.trim() || 'Teammate',
    };
  } catch {
    return null;
  }
}

function waitForIceGathering(pc: DirectPeerConnectionLike): Promise<void> {
  if (pc.iceGatheringState === 'complete') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      pc.onicegatheringstatechange = null;
      pc.onicecandidate = null;
      resolve();
    };
    const timer = window.setTimeout(finish, ICE_GATHER_TIMEOUT_MS);
    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    pc.onicecandidate = (evt) => {
      if (evt.candidate === null) finish();
    };
  });
}

export function createDirectP2pManager(params: {
  ydoc: Y.Doc;
  localClientId: string;
  initialName: string;
  onPeersChange: (peers: PeerInfo[], summaries: DirectPeerSummary[]) => void;
  createPeerConnection?: () => DirectPeerConnectionLike;
}): DirectP2pControls {
  let disposed = false;
  let currentName = params.initialName.trim() || 'Anonymous';
  let inviteSeq = 0;

  const entries = new Map<string, DirectPeerEntry>();

  const makePc = (): DirectPeerConnectionLike => {
    if (params.createPeerConnection) {
      return params.createPeerConnection();
    }
    if (typeof RTCPeerConnection === 'undefined') {
      throw new Error('WebRTC is not available in this browser.');
    }
    // Empty iceServers keeps candidate gathering strictly on the local network (zero external STUN/servers).
    return new RTCPeerConnection({ iceServers: [] }) as unknown as DirectPeerConnectionLike;
  };

  const emitPeers = () => {
    const now = Date.now();
    const peerInfos: PeerInfo[] = [];
    const summaries: DirectPeerSummary[] = [];

    for (const entry of entries.values()) {
      summaries.push({
        peerId: entry.peerId || entry.id,
        name: entry.name,
        state: entry.state,
      });
      if (entry.state === 'connected' && entry.peerId) {
        peerInfos.push({
          clientId: entry.peerId,
          name: entry.name,
          isSelf: false,
          lastSeen: now,
        });
      }
    }

    params.onPeersChange(peerInfos, summaries);
  };

  const sendMessage = (dc: DataChannelLike | null, msg: DirectWireMessage) => {
    if (!dc || dc.readyState !== 'open') return;
    try {
      dc.send(JSON.stringify(msg));
    } catch {
      // Ignore transient channel write errors.
    }
  };

  const broadcastMessage = (msg: DirectWireMessage, excludeEntryId?: string) => {
    for (const entry of entries.values()) {
      if (entry.id === excludeEntryId) continue;
      sendMessage(entry.dc, msg);
    }
  };

  const removeEntry = (entryId: string) => {
    const entry = entries.get(entryId);
    if (!entry) return;
    entries.delete(entryId);
    try {
      entry.dc?.close();
    } catch {
      // Ignore close errors.
    }
    try {
      entry.pc.close();
    } catch {
      // Ignore close errors.
    }
    emitPeers();
  };

  const attachDataChannel = (entry: DirectPeerEntry, dc: DataChannelLike) => {
    entry.dc = dc;

    dc.onopen = () => {
      if (disposed) return;
      entry.state = 'connected';
      emitPeers();
      // Push full CRDT state and presence immediately on connect.
      sendMessage(dc, {
        type: 'presence',
        clientId: params.localClientId,
        name: currentName,
      });
      sendMessage(dc, {
        type: 'yjs',
        senderId: params.localClientId,
        b64: bytesToBase64(Y.encodeStateAsUpdate(params.ydoc)),
      });
    };

    dc.onmessage = (event) => {
      if (disposed) return;
      try {
        const msg = JSON.parse(event.data) as DirectWireMessage;
        if (msg.type === 'yjs') {
          if (msg.senderId === params.localClientId) return;
          const update = base64ToBytes(msg.b64);
          Y.applyUpdate(params.ydoc, update, 'remote');
          // Forward to other directly connected peers so a hub can sync a whole LAN group.
          broadcastMessage(msg, entry.id);
          return;
        }
        if (msg.type === 'presence') {
          if (msg.clientId === params.localClientId) return;
          if (msg.leaving) {
            removeEntry(entry.id);
            return;
          }
          entry.peerId = msg.clientId;
          entry.name = msg.name.trim() || 'Teammate';
          emitPeers();
        }
      } catch {
        // Ignore malformed messages.
      }
    };

    dc.onclose = () => {
      removeEntry(entry.id);
    };
  };

  const onYDocUpdate = (update: Uint8Array, origin: unknown) => {
    if (disposed || origin === 'remote') return;
    broadcastMessage({
      type: 'yjs',
      senderId: params.localClientId,
      b64: bytesToBase64(update),
    });
  };

  params.ydoc.on('update', onYDocUpdate);

  return {
    async createOffer() {
      if (disposed) throw new Error('Connection manager is closed.');
      const inviteId = `invite-${++inviteSeq}`;
      const pc = makePc();
      const entry: DirectPeerEntry = {
        id: inviteId,
        peerId: '',
        name: 'Waiting for colleague…',
        pc,
        dc: null,
        state: 'connecting',
      };
      entries.set(inviteId, entry);

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          removeEntry(inviteId);
        }
      };

      const dc = pc.createDataChannel('standup-sync');
      attachDataChannel(entry, dc);

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitForIceGathering(pc);

      const localSdp = pc.localDescription?.sdp ?? offer.sdp ?? '';
      const offerCode = encodeHandshakePayload({
        v: 1,
        t: 'offer',
        sdp: localSdp,
        id: params.localClientId,
        name: currentName,
      });

      emitPeers();
      return { inviteId, offerCode };
    },

    async acceptOffer(offerCode: string) {
      if (disposed) throw new Error('Connection manager is closed.');
      const decoded = decodeHandshakePayload(offerCode);
      if (!decoded || decoded.t !== 'offer') {
        throw new Error('Invalid invite code. Paste the full invite code from your colleague.');
      }

      const entryId = `join-${++inviteSeq}`;
      const pc = makePc();
      const entry: DirectPeerEntry = {
        id: entryId,
        peerId: decoded.id,
        name: decoded.name,
        pc,
        dc: null,
        state: 'connecting',
      };
      entries.set(entryId, entry);

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          removeEntry(entryId);
        }
      };

      pc.ondatachannel = (evt) => {
        attachDataChannel(entry, evt.channel);
      };

      await pc.setRemoteDescription({ type: 'offer', sdp: decoded.sdp });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await waitForIceGathering(pc);

      const localSdp = pc.localDescription?.sdp ?? answer.sdp ?? '';
      const answerCode = encodeHandshakePayload({
        v: 1,
        t: 'answer',
        sdp: localSdp,
        id: params.localClientId,
        name: currentName,
      });

      emitPeers();
      return { peerId: decoded.id, answerCode };
    },

    async acceptAnswer(inviteId: string, answerCode: string) {
      if (disposed) throw new Error('Connection manager is closed.');
      const entry = entries.get(inviteId);
      if (!entry) {
        throw new Error('No pending invite found. Generate a fresh invite code first.');
      }
      const decoded = decodeHandshakePayload(answerCode);
      if (!decoded || decoded.t !== 'answer') {
        throw new Error('Invalid answer code. Paste the full answer code from your colleague.');
      }

      entry.peerId = decoded.id;
      entry.name = decoded.name;
      await entry.pc.setRemoteDescription({ type: 'answer', sdp: decoded.sdp });
      emitPeers();
    },

    cancelInvite(inviteId: string) {
      removeEntry(inviteId);
    },

    disconnectPeer(peerId: string) {
      for (const entry of entries.values()) {
        if (entry.peerId === peerId || entry.id === peerId) {
          removeEntry(entry.id);
          break;
        }
      }
    },

    updateName(name: string) {
      currentName = name.trim() || 'Anonymous';
      broadcastMessage({
        type: 'presence',
        clientId: params.localClientId,
        name: currentName,
      });
    },

    destroy() {
      disposed = true;
      params.ydoc.off('update', onYDocUpdate);
      broadcastMessage({
        type: 'presence',
        clientId: params.localClientId,
        name: currentName,
        leaving: true,
      });
      for (const id of Array.from(entries.keys())) {
        removeEntry(id);
      }
    },
  };
}

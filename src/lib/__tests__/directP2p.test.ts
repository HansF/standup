import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  createDirectP2pManager,
  decodeHandshakePayload,
  encodeHandshakePayload,
} from '../directP2p';
import { addTopic, readStandupSnapshot } from '../standupStore';

class FakeDataChannel {
  readyState = 'connecting';
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  peer: FakeDataChannel | null = null;

  openPair(other: FakeDataChannel) {
    this.peer = other;
    other.peer = this;
    this.readyState = 'open';
    other.readyState = 'open';
    this.onopen?.();
    other.onopen?.();
  }

  send(data: string) {
    if (this.readyState !== 'open' || !this.peer || this.peer.readyState !== 'open') return;
    this.peer.onmessage?.({ data });
  }

  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.onclose?.();
    if (this.peer && this.peer.readyState !== 'closed') {
      this.peer.readyState = 'closed';
      this.peer.onclose?.();
    }
  }
}

class FakePeerConnection {
  iceGatheringState: RTCIceGatheringState = 'complete';
  connectionState: RTCPeerConnectionState = 'new';
  localDescription: RTCSessionDescriptionInit | null = null;
  onicegatheringstatechange: (() => void) | null = null;
  onicecandidate: ((event: { candidate: RTCIceCandidate | null }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ondatachannel: ((event: { channel: { readyState: string; onopen: (() => void) | null; onclose: (() => void) | null; onmessage: ((event: { data: string }) => void) | null; send: (data: string) => void; close: () => void } }) => void) | null = null;
  dc: FakeDataChannel | null = null;
  private readonly label: string;

  constructor(label: string) {
    this.label = label;
  }

  createDataChannel() {
    this.dc = new FakeDataChannel();
    return this.dc;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'offer', sdp: `v=0\r\no=- ${this.label} 1 IN IP4 127.0.0.1\r\n` };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'answer', sdp: `v=0\r\no=- ${this.label} 2 IN IP4 127.0.0.1\r\n` };
  }

  async setLocalDescription(desc: RTCSessionDescriptionInit) {
    this.localDescription = desc;
  }

  async setRemoteDescription() {
    // No-op in mock.
  }

  close() {
    this.connectionState = 'closed';
    this.dc?.close();
  }
}

describe('directP2p serverless WebRTC sync', () => {
  it('encodes and decodes handshake codes and rejects malformed input', () => {
    const code = encodeHandshakePayload({
      v: 1,
      t: 'offer',
      sdp: 'v=0\r\ns=-\r\n',
      id: 'peer-1',
      name: 'Hans',
    });
    expect(code.startsWith('standup-p2p:')).toBe(true);
    expect(decodeHandshakePayload(code)).toEqual({
      v: 1,
      t: 'offer',
      sdp: 'v=0\r\ns=-\r\n',
      id: 'peer-1',
      name: 'Hans',
    });
    expect(decodeHandshakePayload('not-valid')).toBeNull();
    expect(decodeHandshakePayload('')).toBeNull();
  });

  it('syncs Yjs topics and peer presence over a manual offer/answer DataChannel', async () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const pcA = new FakePeerConnection('a');
    const pcB = new FakePeerConnection('b');

    let peersA: string[] = [];
    let peersB: string[] = [];

    const mgrA = createDirectP2pManager({
      ydoc: docA,
      localClientId: 'client-a',
      initialName: 'Hans',
      createPeerConnection: () => pcA,
      onPeersChange: (list) => {
        peersA = list.map((p) => p.name);
      },
    });

    const mgrB = createDirectP2pManager({
      ydoc: docB,
      localClientId: 'client-b',
      initialName: 'Maya',
      createPeerConnection: () => pcB,
      onPeersChange: (list) => {
        peersB = list.map((p) => p.name);
      },
    });

    // Existing topic on A before connecting.
    addTopic(docA, {
      authorName: 'Hans',
      authorClientId: 'client-a',
      text: 'LAN sync test topic',
    });

    // Step 1: A creates invite offer, B accepts and produces answer, A applies answer.
    const { inviteId, offerCode } = await mgrA.createOffer();
    const { answerCode } = await mgrB.acceptOffer(offerCode);
    await mgrA.acceptAnswer(inviteId, answerCode);

    // Simulate WebRTC delivering the DataChannel to B and opening the pair.
    const dcB = new FakeDataChannel();
    pcB.dc = dcB;
    pcB.ondatachannel?.({ channel: dcB });
    pcA.dc!.openPair(dcB);

    // A's pre-existing topic and both peer names should sync immediately.
    expect(readStandupSnapshot(docB).queuedTopics.map((t) => t.text)).toEqual([
      'LAN sync test topic',
    ]);
    expect(peersA).toEqual(['Maya']);
    expect(peersB).toEqual(['Hans']);

    // Live update from B syncs back to A.
    addTopic(docB, {
      authorName: 'Maya',
      authorClientId: 'client-b',
      text: 'Follow-up from Maya',
    });
    expect(readStandupSnapshot(docA).queuedTopics.map((t) => t.text)).toEqual([
      'LAN sync test topic',
      'Follow-up from Maya',
    ]);

    mgrA.destroy();
    mgrB.destroy();
    expect(peersA).toEqual([]);
  });
});

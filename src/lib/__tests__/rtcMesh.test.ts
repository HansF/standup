import { describe, expect, it } from 'vitest';
import {
  createRtcMesh,
  type PeerConnectionLike,
  type RtcMeshSnapshot,
  type RtcSignalPayload,
} from '../rtcMesh';
import { smoothMaskEma } from '../webglBlurRenderer';

let idSeq = 0;

function createFakeTrack(kind: 'audio' | 'video'): MediaStreamTrack {
  let stopped = false;
  const track = {
    id: `track-${++idSeq}`,
    kind,
    enabled: true,
    readyState: 'live' as MediaStreamTrackState,
    onended: null as (() => void) | null,
    onmute: null as (() => void) | null,
    onunmute: null as (() => void) | null,
    stop() {
      if (stopped) return;
      stopped = true;
      track.readyState = 'ended';
    },
  };
  return track as unknown as MediaStreamTrack;
}

function createFakeStream(initialTracks: MediaStreamTrack[] = []): MediaStream {
  const tracks = [...initialTracks];
  const stream = {
    id: `stream-${++idSeq}`,
    addTrack(track: MediaStreamTrack) {
      if (!tracks.includes(track)) {
        tracks.push(track);
      }
    },
    removeTrack(track: MediaStreamTrack) {
      const idx = tracks.indexOf(track);
      if (idx !== -1) tracks.splice(idx, 1);
    },
    getTracks() {
      return [...tracks];
    },
    getAudioTracks() {
      return tracks.filter((t) => t.kind === 'audio');
    },
    getVideoTracks() {
      return tracks.filter((t) => t.kind === 'video');
    },
  };
  return stream as unknown as MediaStream;
}

class FakePeerConnection implements PeerConnectionLike {
  signalingState: RTCSignalingState = 'stable';
  connectionState: RTCPeerConnectionState = 'connected';
  remoteDescription: RTCSessionDescriptionInit | null = null;
  localDescription: RTCSessionDescriptionInit | null = null;
  onnegotiationneeded: (() => void) | null = null;
  onicecandidate: ((event: { candidate: RTCIceCandidate | RTCIceCandidateInit | null }) => void) | null = null;
  ontrack: ((event: { track: MediaStreamTrack; streams: readonly MediaStream[] }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;

  addedIceCandidates: RTCIceCandidateInit[] = [];
  replacedTracks: MediaStreamTrack[] = [];
  offerCount = 0;
  closed = false;
  partner: FakePeerConnection | null = null;
  private senders = new Map<RTCRtpSender, { track: MediaStreamTrack; streams: MediaStream[] }>();
  private negotiationQueued = false;

  addTrack(track: MediaStreamTrack, ...streams: MediaStream[]): RTCRtpSender {
    const entry = { track, streams };
    const sender = {
      get track() {
        return entry.track;
      },
      replaceTrack: async (nextTrack: MediaStreamTrack | null) => {
        if (nextTrack) {
          entry.track = nextTrack;
          this.replacedTracks.push(nextTrack);
        }
      },
    } as unknown as RTCRtpSender;
    this.senders.set(sender, entry);
    this.queueNegotiation();
    return sender;
  }

  removeTrack(sender: RTCRtpSender): void {
    this.senders.delete(sender);
    this.queueNegotiation();
  }

  private queueNegotiation() {
    if (this.negotiationQueued || this.closed) return;
    this.negotiationQueued = true;
    queueMicrotask(() => {
      this.negotiationQueued = false;
      if (!this.closed) {
        this.onnegotiationneeded?.();
      }
    });
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    this.offerCount++;
    return { type: 'offer', sdp: `offer-${++idSeq}` };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'answer', sdp: `answer-${++idSeq}` };
  }

  async setLocalDescription(description?: RTCSessionDescriptionInit): Promise<void> {
    if (description) {
      this.localDescription = description;
      this.signalingState = description.type === 'offer' ? 'have-local-offer' : 'stable';
    }
  }

  async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = description;
    this.signalingState = description.type === 'offer' ? 'have-remote-offer' : 'stable';

    if (description.type === 'offer' && this.partner) {
      for (const { track, streams } of this.partner.senders.values()) {
        // Real WebRTC delivers separate remote MediaStreamTrack instances on the receiver.
        const remoteTrack = createFakeTrack(track.kind as 'audio' | 'video');
        const remoteStream = streams[0]
          ? ({ ...streams[0], id: streams[0].id } as MediaStream)
          : createFakeStream([remoteTrack]);
        this.ontrack?.({ track: remoteTrack, streams: [remoteStream] });
      }
    }
  }

  async addIceCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    if (!this.remoteDescription) {
      throw new Error('Remote description not set');
    }
    this.addedIceCandidates.push(candidate);
  }

  close(): void {
    this.closed = true;
    this.connectionState = 'closed';
  }
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
}

describe('rtcMesh WebRTC negotiation and media classification', () => {
  it('negotiates camera, mic, and screen share streams and stops screen share via track.onended', async () => {
    const pcAB = new FakePeerConnection();
    const pcBA = new FakePeerConnection();
    pcAB.partner = pcBA;
    pcBA.partner = pcAB;

    let snapA: RtcMeshSnapshot | null = null;
    let snapB: RtcMeshSnapshot | null = null;
    const screenTracks: MediaStreamTrack[] = [];

    let meshA!: ReturnType<typeof createRtcMesh>;
    let meshB!: ReturnType<typeof createRtcMesh>;

    meshA = createRtcMesh({
      localClientId: 'peer-a',
      sendSignal: (to, payload) => {
        if (to === 'peer-b') {
          void meshB.handleSignal('peer-a', payload);
        }
      },
      onStateChange: (s) => {
        snapA = s;
      },
      createPeerConnection: () => pcAB,
      createMediaStream: () => createFakeStream(),
      getUserMedia: async (constraints) => {
        const tracks: MediaStreamTrack[] = [];
        if (constraints.audio) tracks.push(createFakeTrack('audio'));
        if (constraints.video) tracks.push(createFakeTrack('video'));
        return createFakeStream(tracks);
      },
      getDisplayMedia: async () => {
        const t = createFakeTrack('video');
        screenTracks.push(t);
        return createFakeStream([t]);
      },
    });

    meshB = createRtcMesh({
      localClientId: 'peer-b',
      sendSignal: (to, payload) => {
        if (to === 'peer-a') {
          void meshA.handleSignal('peer-b', payload);
        }
      },
      onStateChange: (s) => {
        snapB = s;
      },
      createPeerConnection: () => pcBA,
      createMediaStream: () => createFakeStream(),
      getUserMedia: async () => createFakeStream([createFakeTrack('audio')]),
    });

    meshA.syncOnlinePeers(['peer-a', 'peer-b']);
    meshB.syncOnlinePeers(['peer-a', 'peer-b']);

    await meshA.toggleMic();
    await meshA.toggleCamera();
    await meshA.toggleScreenShare();
    await flushMicrotasks();

    expect(snapA!.local.micEnabled).toBe(true);
    expect(snapA!.local.camEnabled).toBe(true);
    expect(snapA!.local.screenEnabled).toBe(true);
    expect(snapA!.local.cameraStream?.id).not.toBe(snapA!.local.screenStream?.id);

    const remoteAOnB = snapB!.remotePeers.find((p) => p.clientId === 'peer-a');
    expect(remoteAOnB).toBeDefined();
    expect(remoteAOnB!.micEnabled).toBe(true);
    expect(remoteAOnB!.camEnabled).toBe(true);
    expect(remoteAOnB!.screenEnabled).toBe(true);
    expect(remoteAOnB!.cameraStream).not.toBeNull();
    expect(remoteAOnB!.screenStream).not.toBeNull();
    expect(remoteAOnB!.cameraStream!.id).not.toBe(remoteAOnB!.screenStream!.id);

    // Turning off camera keeps mic enabled on the same cameraStream.
    await meshA.toggleCamera();
    await flushMicrotasks();
    expect(snapA!.local.camEnabled).toBe(false);
    expect(snapA!.local.micEnabled).toBe(true);
    expect(snapB!.remotePeers[0].camEnabled).toBe(false);
    expect(snapB!.remotePeers[0].micEnabled).toBe(true);

    // Browser's native "Stop sharing" button triggers track.onended.
    screenTracks[0].onended?.(new Event('ended'));
    await flushMicrotasks();
    expect(snapA!.local.screenEnabled).toBe(false);
    expect(snapB!.remotePeers[0].screenEnabled).toBe(false);
    expect(snapB!.remotePeers[0].screenStream).toBeNull();

    meshA.destroy();
    meshB.destroy();
  });

  it('buffers ICE candidates before remoteDescription and resolves simultaneous offer glare politely', async () => {
    const pcPolite = new FakePeerConnection();
    const pcImpolite = new FakePeerConnection();
    pcPolite.partner = pcImpolite;
    pcImpolite.partner = pcPolite;

    let meshPolite!: ReturnType<typeof createRtcMesh>;
    let meshImpolite!: ReturnType<typeof createRtcMesh>;

    meshPolite = createRtcMesh({
      localClientId: 'aaa-polite',
      sendSignal: (to, payload) => {
        if (to === 'zzz-impolite') {
          void meshImpolite.handleSignal('aaa-polite', payload);
        }
      },
      onStateChange: () => {},
      createPeerConnection: () => pcPolite,
      createMediaStream: () => createFakeStream(),
      getUserMedia: async () => createFakeStream([createFakeTrack('audio')]),
    });

    meshImpolite = createRtcMesh({
      localClientId: 'zzz-impolite',
      sendSignal: (to, payload) => {
        if (to === 'aaa-polite') {
          void meshPolite.handleSignal('zzz-impolite', payload);
        }
      },
      onStateChange: () => {},
      createPeerConnection: () => pcImpolite,
      createMediaStream: () => createFakeStream(),
      getUserMedia: async () => createFakeStream([createFakeTrack('audio')]),
    });

    // ICE candidate arrives before any remoteDescription is set.
    await meshPolite.handleSignal('zzz-impolite', {
      kind: 'ice',
      candidate: { candidate: 'candidate:1 1 udp 1 127.0.0.1 9999 typ host' },
    });
    expect(pcPolite.addedIceCandidates).toHaveLength(0);

    // Both sides start media simultaneously (offer glare).
    await Promise.all([meshPolite.toggleMic(), meshImpolite.toggleMic()]);
    await flushMicrotasks();

    // Buffered ICE candidate was flushed once remoteDescription settled.
    expect(pcPolite.addedIceCandidates).toHaveLength(1);
    expect(pcImpolite.signalingState).toBe('stable');

    meshPolite.destroy();
    meshImpolite.destroy();
  });

  it('closes peer connection when a previously online peer leaves', async () => {
    const pc = new FakePeerConnection();
    let latestState: RtcMeshSnapshot | null = null;

    const mesh = createRtcMesh({
      localClientId: 'peer-a',
      sendSignal: () => {},
      onStateChange: (s) => {
        latestState = s;
      },
      createPeerConnection: () => pc,
      createMediaStream: () => createFakeStream(),
      getUserMedia: async () => createFakeStream([createFakeTrack('video')]),
    });

    mesh.syncOnlinePeers(['peer-a', 'peer-b']);
    await mesh.toggleCamera();
    expect(latestState!.remotePeers).toHaveLength(1);
    expect(pc.closed).toBe(false);

    mesh.syncOnlinePeers(['peer-a']);
    expect(pc.closed).toBe(true);
    expect(latestState!.remotePeers).toHaveLength(0);

    mesh.destroy();
  });

  it('smooths masks with temporal EMA and hot-swaps background blur via replaceTrack without extra offers', async () => {
    const curr = new Float32Array([-0.2, 0.5, 1.4]);
    const prev = new Uint8Array([100, 100, 100]);
    const out = new Uint8Array(3);

    smoothMaskEma(curr, prev, out, false);
    expect(Array.from(out)).toEqual([0, 128, 255]);

    smoothMaskEma(new Float32Array([1.0, 0.0, 0.5]), out, out, true);
    // (0*77 + 255*179)>>8 = 178, (128*77 + 0*179)>>8 = 38, (255*77 + 128*179)>>8 = 166
    expect(Array.from(out)).toEqual([178, 38, 166]);

    const pc = new FakePeerConnection();
    const rawCamTrack = createFakeTrack('video');
    const blurredTrack1 = createFakeTrack('video');
    const blurredTrack2 = createFakeTrack('video');
    let blurCount = 0;
    let snap: RtcMeshSnapshot | null = null;

    const mesh = createRtcMesh({
      localClientId: 'peer-a',
      sendSignal: () => {},
      onStateChange: (s) => {
        snap = s;
      },
      createPeerConnection: () => pc,
      createMediaStream: () => createFakeStream(),
      getUserMedia: async () => createFakeStream([rawCamTrack]),
      createBlurProcessor: async () => {
        const outputTrack = blurCount === 0 ? blurredTrack1 : blurredTrack2;
        blurCount++;
        return {
          outputTrack,
          destroy: () => {},
        };
      },
    });

    mesh.syncOnlinePeers(['peer-a', 'peer-b']);

    // Pre-arm blur BEFORE starting camera -> only blurredTrack1 is ever added to PeerConnection.
    await mesh.toggleBlur();
    expect(snap!.local.blurEnabled).toBe(true);
    await mesh.toggleCamera();
    await flushMicrotasks();

    expect(pc.offerCount).toBe(1);
    expect(snap!.local.cameraStream?.getVideoTracks()[0].id).toBe(blurredTrack1.id);

    // Toggle blur OFF live -> calls replaceTrack(rawCamTrack) with zero new SDP offers.
    await mesh.toggleBlur();
    await flushMicrotasks();
    expect(snap!.local.blurEnabled).toBe(false);
    expect(pc.replacedTracks.map((t) => t.id)).toEqual([rawCamTrack.id]);
    expect(pc.offerCount).toBe(1);

    // Toggle blur ON live -> calls replaceTrack(blurredTrack2) with zero new SDP offers.
    await mesh.toggleBlur();
    await flushMicrotasks();
    expect(snap!.local.blurEnabled).toBe(true);
    expect(pc.replacedTracks.map((t) => t.id)).toEqual([rawCamTrack.id, blurredTrack2.id]);
    expect(pc.offerCount).toBe(1);

    mesh.destroy();
  });

  it('batches rapid trickle-ICE candidates into a single ice-batch signal', async () => {
    const pcA = new FakePeerConnection();
    const pcB = new FakePeerConnection();
    pcA.partner = pcB;
    pcB.partner = pcA;

    const sentToB: RtcSignalPayload[] = [];
    let meshB!: ReturnType<typeof createRtcMesh>;

    const meshA = createRtcMesh({
      localClientId: 'peer-a',
      iceBatchWindowMs: 20,
      sendSignal: (to, payload) => {
        if (to === 'peer-b') {
          sentToB.push(payload);
          void meshB.handleSignal('peer-a', payload);
        }
      },
      onStateChange: () => {},
      createPeerConnection: () => pcA,
      createMediaStream: () => createFakeStream(),
      getUserMedia: async () => createFakeStream([createFakeTrack('audio')]),
    });

    meshB = createRtcMesh({
      localClientId: 'peer-b',
      iceBatchWindowMs: 20,
      sendSignal: (to, payload) => {
        if (to === 'peer-a') {
          void meshA.handleSignal('peer-b', payload);
        }
      },
      onStateChange: () => {},
      createPeerConnection: () => pcB,
      createMediaStream: () => createFakeStream(),
    });

    meshA.syncOnlinePeers(['peer-a', 'peer-b']);
    await meshA.toggleMic();
    await flushMicrotasks();

    pcA.onicecandidate?.({ candidate: { candidate: 'c1' } });
    pcA.onicecandidate?.({ candidate: { candidate: 'c2' } });
    pcA.onicecandidate?.({ candidate: { candidate: 'c3' } });

    await new Promise((resolve) => setTimeout(resolve, 40));

    const iceBatches = sentToB.filter((p) => p.kind === 'ice-batch');
    expect(iceBatches).toHaveLength(1);
    expect(iceBatches[0].kind === 'ice-batch' ? iceBatches[0].candidates : []).toHaveLength(3);
    expect(pcB.addedIceCandidates).toHaveLength(3);

    meshA.destroy();
    meshB.destroy();
  });
});

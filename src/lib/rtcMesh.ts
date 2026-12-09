export interface PeerMediaMeta {
  camStreamId: string | null;
  screenStreamId: string | null;
  micEnabled: boolean;
  camEnabled: boolean;
  screenEnabled: boolean;
}

export type RtcSignalPayload =
  | { kind: 'description'; description: RTCSessionDescriptionInit; meta: PeerMediaMeta }
  | { kind: 'ice'; candidate: RTCIceCandidateInit }
  | { kind: 'ice-batch'; candidates: RTCIceCandidateInit[] }
  | { kind: 'meta'; meta: PeerMediaMeta };

export interface LocalMediaState {
  micEnabled: boolean;
  camEnabled: boolean;
  screenEnabled: boolean;
  blurEnabled: boolean;
  blurLoading: boolean;
  cameraStream: MediaStream | null;
  screenStream: MediaStream | null;
}

export interface RemotePeerMedia {
  clientId: string;
  cameraStream: MediaStream | null;
  screenStream: MediaStream | null;
  micEnabled: boolean;
  camEnabled: boolean;
  screenEnabled: boolean;
  connectionState: RTCPeerConnectionState;
}

export interface RtcMeshSnapshot {
  local: LocalMediaState;
  remotePeers: RemotePeerMedia[];
}

export interface BackgroundBlurProcessorLike {
  outputTrack: MediaStreamTrack;
  destroy: () => void;
}

export interface PeerConnectionLike {
  signalingState: RTCSignalingState;
  connectionState: RTCPeerConnectionState;
  remoteDescription: RTCSessionDescriptionInit | null;
  localDescription: RTCSessionDescriptionInit | null;
  onnegotiationneeded: (() => void) | null;
  onicecandidate: ((event: { candidate: RTCIceCandidate | RTCIceCandidateInit | null }) => void) | null;
  ontrack: ((event: { track: MediaStreamTrack; streams: readonly MediaStream[] }) => void) | null;
  onconnectionstatechange: (() => void) | null;
  addTrack(track: MediaStreamTrack, ...streams: MediaStream[]): RTCRtpSender;
  removeTrack(sender: RTCRtpSender): void;
  createOffer(): Promise<RTCSessionDescriptionInit>;
  createAnswer(): Promise<RTCSessionDescriptionInit>;
  setLocalDescription(description?: RTCSessionDescriptionInit): Promise<void>;
  setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void>;
  addIceCandidate(candidate: RTCIceCandidateInit): Promise<void>;
  close(): void;
}

export interface RtcMeshOptions {
  localClientId: string;
  sendSignal: (to: string, payload: RtcSignalPayload) => void;
  onStateChange: (snapshot: RtcMeshSnapshot) => void;
  onError?: (message: string) => void;
  iceBatchWindowMs?: number;
  createPeerConnection?: (config: RTCConfiguration) => PeerConnectionLike;
  createMediaStream?: () => MediaStream;
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  getDisplayMedia?: (options?: DisplayMediaStreamOptions) => Promise<MediaStream>;
  createBlurProcessor?: (rawTrack: MediaStreamTrack) => Promise<BackgroundBlurProcessorLike>;
}

interface PeerEntry {
  clientId: string;
  pc: PeerConnectionLike;
  polite: boolean;
  makingOffer: boolean;
  ignoreOffer: boolean;
  isSettingRemoteAnswerPending: boolean;
  pendingIce: RTCIceCandidateInit[];
  outgoingIce: RTCIceCandidateInit[];
  iceFlushTimer: ReturnType<typeof setTimeout> | null;
  meta: PeerMediaMeta;
  streamsById: Map<string, MediaStream>;
  micSender: RTCRtpSender | null;
  camSender: RTCRtpSender | null;
  screenSender: RTCRtpSender | null;
}

const DEFAULT_ICE_BATCH_MS = 25;

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  {
    urls: [
      'stun:stun.l.google.com:19302',
      'stun:stun1.l.google.com:19302',
      'stun:stun.cloudflare.com:3478',
    ],
  },
];

function formatMediaError(err: unknown, action: 'mic' | 'camera' | 'screen'): string {
  const name = err instanceof DOMException ? err.name : '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    if (action === 'screen') {
      return 'Screen sharing permission was cancelled or denied.';
    }
    return `Browser permission for your ${action === 'mic' ? 'microphone' : 'camera'} was denied.`;
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return `No ${action === 'mic' ? 'microphone' : 'camera'} device was found.`;
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return `Your ${action === 'mic' ? 'microphone' : 'camera'} is already in use by another app.`;
  }
  return `Unable to start ${action === 'screen' ? 'screen sharing' : action}.`;
}

function setTrackHint(track: MediaStreamTrack, hint: 'motion' | 'detail'): void {
  try {
    track.contentHint = hint;
  } catch {
    // contentHint may be read-only in some environments.
  }
}

function tuneVideoSender(sender: RTCRtpSender, kind: 'camera' | 'screen'): void {
  try {
    if (typeof sender.getParameters !== 'function' || typeof sender.setParameters !== 'function') {
      return;
    }
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) {
      params.encodings = [{}];
    }
    if (kind === 'camera') {
      params.encodings[0].maxBitrate = 1_200_000;
      params.encodings[0].maxFramerate = 30;
    } else {
      params.degradationPreference = 'maintain-resolution';
      params.encodings[0].maxBitrate = 2_000_000;
    }
    void sender.setParameters(params).catch(() => {});
  } catch {
    // Ignore unsupported sender parameter tuning.
  }
}

export function createRtcMesh(options: RtcMeshOptions) {
  let disposed = false;
  let onlinePeerIds = new Set<string>();
  const iceBatchWindowMs = options.iceBatchWindowMs ?? DEFAULT_ICE_BATCH_MS;

  let micTrack: MediaStreamTrack | null = null;
  let rawCamTrack: MediaStreamTrack | null = null;
  let activeCamTrack: MediaStreamTrack | null = null;
  let screenTrack: MediaStreamTrack | null = null;
  let cameraStream: MediaStream | null = null;
  let screenStream: MediaStream | null = null;
  let blurSession: BackgroundBlurProcessorLike | null = null;
  let blurEnabled = false;
  let blurLoading = false;
  let blurOpSeq = 0;

  const peers = new Map<string, PeerEntry>();

  const makeStream = (): MediaStream => {
    if (options.createMediaStream) {
      return options.createMediaStream();
    }
    return new MediaStream();
  };

  const makePeerConnection = (): PeerConnectionLike => {
    if (options.createPeerConnection) {
      return options.createPeerConnection({ iceServers: DEFAULT_ICE_SERVERS });
    }
    return new RTCPeerConnection({ iceServers: DEFAULT_ICE_SERVERS }) as unknown as PeerConnectionLike;
  };

  const acquireBlurProcessor = async (
    track: MediaStreamTrack,
  ): Promise<BackgroundBlurProcessorLike> => {
    if (options.createBlurProcessor) {
      return options.createBlurProcessor(track);
    }
    const mod = await import('./backgroundBlur');
    return mod.createBackgroundBlurSession(track);
  };

  const getLocalMeta = (): PeerMediaMeta => ({
    camStreamId: cameraStream ? cameraStream.id : null,
    screenStreamId: screenStream ? screenStream.id : null,
    micEnabled: Boolean(micTrack && micTrack.readyState === 'live' && micTrack.enabled),
    camEnabled: Boolean(activeCamTrack && activeCamTrack.readyState === 'live' && activeCamTrack.enabled),
    screenEnabled: Boolean(screenTrack && screenTrack.readyState === 'live' && screenTrack.enabled),
  });

  const hasLocalMedia = (): boolean => Boolean(micTrack || activeCamTrack || screenTrack);

  const resolveRemoteStreams = (entry: PeerEntry): {
    camera: MediaStream | null;
    screen: MediaStream | null;
  } => {
    const { meta, streamsById } = entry;
    let camera: MediaStream | null =
      meta.camStreamId && (meta.camEnabled || meta.micEnabled)
        ? (streamsById.get(meta.camStreamId) ?? null)
        : null;
    let screen: MediaStream | null =
      meta.screenStreamId && meta.screenEnabled
        ? (streamsById.get(meta.screenStreamId) ?? null)
        : null;

    if (!camera && (meta.camEnabled || meta.micEnabled)) {
      for (const [id, stream] of streamsById.entries()) {
        if (id !== meta.screenStreamId) {
          camera = stream;
          break;
        }
      }
    }
    if (!screen && meta.screenEnabled) {
      for (const [id, stream] of streamsById.entries()) {
        if (id !== meta.camStreamId && id !== camera?.id) {
          screen = stream;
          break;
        }
      }
    }

    return { camera, screen };
  };

  const emitState = () => {
    if (disposed) return;
    const meta = getLocalMeta();
    const remotePeers: RemotePeerMedia[] = [];

    for (const entry of peers.values()) {
      const { camera, screen } = resolveRemoteStreams(entry);
      remotePeers.push({
        clientId: entry.clientId,
        cameraStream: camera,
        screenStream: screen,
        micEnabled: entry.meta.micEnabled,
        camEnabled: entry.meta.camEnabled,
        screenEnabled: entry.meta.screenEnabled,
        connectionState: entry.pc.connectionState,
      });
    }

    options.onStateChange({
      local: {
        micEnabled: meta.micEnabled,
        camEnabled: meta.camEnabled,
        screenEnabled: meta.screenEnabled,
        blurEnabled,
        blurLoading,
        cameraStream,
        screenStream,
      },
      remotePeers,
    });
  };

  const broadcastMeta = () => {
    const meta = getLocalMeta();
    for (const peerId of peers.keys()) {
      options.sendSignal(peerId, { kind: 'meta', meta });
    }
  };

  const attachLocalTracksToPeer = (entry: PeerEntry) => {
    if (micTrack && cameraStream && !entry.micSender) {
      entry.micSender = entry.pc.addTrack(micTrack, cameraStream);
    }
    if (activeCamTrack && cameraStream && !entry.camSender) {
      entry.camSender = entry.pc.addTrack(activeCamTrack, cameraStream);
      tuneVideoSender(entry.camSender, 'camera');
    }
    if (screenTrack && screenStream && !entry.screenSender) {
      entry.screenSender = entry.pc.addTrack(screenTrack, screenStream);
      tuneVideoSender(entry.screenSender, 'screen');
    }
  };

  const syncTracksToAllPeers = () => {
    for (const entry of peers.values()) {
      attachLocalTracksToPeer(entry);
    }
  };

  const replaceCamTrackAcrossPeers = async (nextTrack: MediaStreamTrack) => {
    if (!cameraStream) return;
    const tasks: Promise<void>[] = [];

    for (const entry of peers.values()) {
      const sender = entry.camSender;
      if (sender && typeof sender.replaceTrack === 'function') {
        tasks.push(
          sender.replaceTrack(nextTrack).catch(() => {
            entry.pc.removeTrack(sender);
            entry.camSender = entry.pc.addTrack(nextTrack, cameraStream!);
            tuneVideoSender(entry.camSender, 'camera');
          }),
        );
      } else {
        if (sender) {
          entry.pc.removeTrack(sender);
        }
        entry.camSender = entry.pc.addTrack(nextTrack, cameraStream);
        tuneVideoSender(entry.camSender, 'camera');
      }
    }

    await Promise.all(tasks);
  };

  const flushOutgoingIce = (entry: PeerEntry) => {
    if (entry.iceFlushTimer !== null) {
      clearTimeout(entry.iceFlushTimer);
      entry.iceFlushTimer = null;
    }
    if (disposed || entry.outgoingIce.length === 0) return;
    const batch = entry.outgoingIce.splice(0, entry.outgoingIce.length);
    options.sendSignal(entry.clientId, {
      kind: 'ice-batch',
      candidates: batch,
    });
  };

  const getOrCreatePeer = (remoteClientId: string): PeerEntry => {
    const existing = peers.get(remoteClientId);
    if (existing) {
      return existing;
    }

    const pc = makePeerConnection();
    const entry: PeerEntry = {
      clientId: remoteClientId,
      pc,
      polite: options.localClientId < remoteClientId,
      makingOffer: false,
      ignoreOffer: false,
      isSettingRemoteAnswerPending: false,
      pendingIce: [],
      outgoingIce: [],
      iceFlushTimer: null,
      meta: {
        camStreamId: null,
        screenStreamId: null,
        micEnabled: false,
        camEnabled: false,
        screenEnabled: false,
      },
      streamsById: new Map(),
      micSender: null,
      camSender: null,
      screenSender: null,
    };

    pc.onnegotiationneeded = () => {
      void (async () => {
        if (disposed || peers.get(remoteClientId) !== entry) return;
        try {
          entry.makingOffer = true;
          const offer = await pc.createOffer();
          if (disposed || peers.get(remoteClientId) !== entry) return;
          await pc.setLocalDescription(offer);
          if (pc.localDescription) {
            options.sendSignal(remoteClientId, {
              kind: 'description',
              description: pc.localDescription,
              meta: getLocalMeta(),
            });
          }
        } catch {
          // Ignore negotiation interruption during teardown or collision.
        } finally {
          entry.makingOffer = false;
        }
      })();
    };

    pc.onicecandidate = (event) => {
      if (disposed || !event.candidate) return;
      const candidateInit =
        typeof (event.candidate as RTCIceCandidate).toJSON === 'function'
          ? (event.candidate as RTCIceCandidate).toJSON()
          : (event.candidate as RTCIceCandidateInit);
      entry.outgoingIce.push(candidateInit);

      if (iceBatchWindowMs <= 0) {
        flushOutgoingIce(entry);
        return;
      }

      if (entry.iceFlushTimer === null) {
        entry.iceFlushTimer = setTimeout(() => {
          flushOutgoingIce(entry);
        }, iceBatchWindowMs);
      }
    };

    pc.ontrack = (event) => {
      if (disposed) return;
      let stream = event.streams[0];
      if (!stream) {
        stream = makeStream();
        stream.addTrack(event.track);
      }
      entry.streamsById.set(stream.id, stream);

      const handleTrackGone = () => {
        emitState();
      };
      event.track.onended = handleTrackGone;
      event.track.onmute = handleTrackGone;
      event.track.onunmute = handleTrackGone;
      emitState();
    };

    pc.onconnectionstatechange = () => {
      emitState();
    };

    peers.set(remoteClientId, entry);
    attachLocalTracksToPeer(entry);
    emitState();
    return entry;
  };

  const closePeer = (remoteClientId: string) => {
    const entry = peers.get(remoteClientId);
    if (!entry) return;
    peers.delete(remoteClientId);
    if (entry.iceFlushTimer !== null) {
      clearTimeout(entry.iceFlushTimer);
      entry.iceFlushTimer = null;
    }
    entry.outgoingIce.length = 0;
    entry.pc.onnegotiationneeded = null;
    entry.pc.onicecandidate = null;
    entry.pc.ontrack = null;
    entry.pc.onconnectionstatechange = null;
    entry.pc.close();
    emitState();
  };

  const ensureConnectedToOnlinePeers = () => {
    if (!hasLocalMedia()) return;
    for (const peerId of onlinePeerIds) {
      if (peerId !== options.localClientId) {
        getOrCreatePeer(peerId);
      }
    }
  };

  const cleanupCameraStreamIfEmpty = () => {
    if (!micTrack && !activeCamTrack) {
      cameraStream = null;
    }
  };

  const stopMicInternal = (notify = true) => {
    if (!micTrack) return;
    const track = micTrack;
    micTrack = null;
    track.onended = null;
    track.stop();
    if (cameraStream) {
      cameraStream.removeTrack(track);
    }
    cleanupCameraStreamIfEmpty();
    for (const entry of peers.values()) {
      if (entry.micSender) {
        entry.pc.removeTrack(entry.micSender);
        entry.micSender = null;
      }
    }
    if (notify) {
      broadcastMeta();
      emitState();
    }
  };

  const stopCamInternal = (notify = true) => {
    blurOpSeq++;
    blurLoading = false;
    const prevBlur = blurSession;
    blurSession = null;
    prevBlur?.destroy();

    const raw = rawCamTrack;
    const active = activeCamTrack;
    rawCamTrack = null;
    activeCamTrack = null;

    if (raw) {
      raw.onended = null;
      raw.stop();
    }
    if (active && active !== raw) {
      active.onended = null;
      active.stop();
    }

    if (cameraStream && active) {
      cameraStream.removeTrack(active);
    }
    cleanupCameraStreamIfEmpty();
    for (const entry of peers.values()) {
      if (entry.camSender) {
        entry.pc.removeTrack(entry.camSender);
        entry.camSender = null;
      }
    }
    if (notify) {
      broadcastMeta();
      emitState();
    }
  };

  const stopScreenInternal = (notify = true) => {
    if (!screenTrack && !screenStream) return;
    const track = screenTrack;
    screenTrack = null;
    screenStream = null;
    if (track) {
      track.onended = null;
      track.stop();
    }
    for (const entry of peers.values()) {
      if (entry.screenSender) {
        entry.pc.removeTrack(entry.screenSender);
        entry.screenSender = null;
      }
    }
    if (notify) {
      broadcastMeta();
      emitState();
    }
  };

  const flushPendingIce = async (entry: PeerEntry) => {
    if (!entry.pc.remoteDescription || entry.isSettingRemoteAnswerPending) {
      return;
    }
    while (entry.pendingIce.length > 0) {
      const nextIce = entry.pendingIce.shift()!;
      try {
        await entry.pc.addIceCandidate(nextIce);
      } catch {
        // Ignore stale candidates after renegotiation/rollback.
      }
    }
  };

  const applyIncomingIce = async (entry: PeerEntry, candidate: RTCIceCandidateInit) => {
    if (!entry.pc.remoteDescription || entry.isSettingRemoteAnswerPending) {
      entry.pendingIce.push(candidate);
      return;
    }
    try {
      await entry.pc.addIceCandidate(candidate);
    } catch {
      if (!entry.ignoreOffer) {
        // Ignore transient late ICE candidates.
      }
    }
  };

  return {
    async toggleMic(): Promise<void> {
      if (disposed) return;
      if (micTrack) {
        stopMicInternal();
        return;
      }

      const acquireAudio =
        options.getUserMedia ??
        ((constraints: MediaStreamConstraints) => navigator.mediaDevices.getUserMedia(constraints));

      try {
        const acquired = await acquireAudio({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
        if (disposed) {
          acquired.getTracks().forEach((t) => t.stop());
          return;
        }
        const [track] = acquired.getAudioTracks();
        if (!track) {
          throw new Error('No audio track returned');
        }
        if (!cameraStream) {
          cameraStream = makeStream();
        }
        cameraStream.addTrack(track);
        micTrack = track;
        track.onended = () => {
          stopMicInternal();
        };
        ensureConnectedToOnlinePeers();
        syncTracksToAllPeers();
        broadcastMeta();
        emitState();
      } catch (err) {
        options.onError?.(formatMediaError(err, 'mic'));
      }
    },

    async toggleCamera(): Promise<void> {
      if (disposed) return;
      if (rawCamTrack) {
        stopCamInternal();
        return;
      }

      const acquireVideo =
        options.getUserMedia ??
        ((constraints: MediaStreamConstraints) => navigator.mediaDevices.getUserMedia(constraints));

      try {
        const acquired = await acquireVideo({
          video: {
            width: { ideal: 1280 },
            height: { ideal: 720 },
            frameRate: { ideal: 30, max: 30 },
          },
        });
        if (disposed) {
          acquired.getTracks().forEach((t) => t.stop());
          return;
        }
        const [track] = acquired.getVideoTracks();
        if (!track) {
          throw new Error('No video track returned');
        }

        setTrackHint(track, 'motion');
        let outgoingTrack = track;
        let createdBlur: BackgroundBlurProcessorLike | null = null;

        if (blurEnabled) {
          const opId = ++blurOpSeq;
          blurLoading = true;
          emitState();
          try {
            createdBlur = await acquireBlurProcessor(track);
            if (disposed || opId !== blurOpSeq || !blurEnabled) {
              createdBlur.destroy();
              if (disposed) {
                track.stop();
                return;
              }
            } else {
              outgoingTrack = createdBlur.outputTrack;
              setTrackHint(outgoingTrack, 'motion');
            }
          } catch {
            blurLoading = false;
            track.stop();
            emitState();
            options.onError?.(
              'Background blur failed to start; camera remained off to keep your background private.',
            );
            return;
          }
          blurLoading = false;
        }

        if (!cameraStream) {
          cameraStream = makeStream();
        }
        rawCamTrack = track;
        blurSession = createdBlur;
        activeCamTrack = outgoingTrack;
        cameraStream.addTrack(outgoingTrack);
        track.onended = () => {
          stopCamInternal();
        };
        ensureConnectedToOnlinePeers();
        syncTracksToAllPeers();
        broadcastMeta();
        emitState();
      } catch (err) {
        options.onError?.(formatMediaError(err, 'camera'));
      }
    },

    async toggleBlur(): Promise<void> {
      if (disposed) return;

      // Pre-armed / disarm while camera is off.
      if (!rawCamTrack) {
        blurOpSeq++;
        blurEnabled = !blurEnabled;
        blurLoading = false;
        emitState();
        return;
      }

      if (blurEnabled) {
        // Turn blur OFF live via replaceTrack(rawCamTrack) — zero SDP renegotiation.
        blurOpSeq++;
        blurEnabled = false;
        blurLoading = false;
        const prevBlur = blurSession;
        blurSession = null;
        const oldActive = activeCamTrack;
        activeCamTrack = rawCamTrack;

        if (cameraStream && oldActive && oldActive !== rawCamTrack) {
          cameraStream.removeTrack(oldActive);
          cameraStream.addTrack(rawCamTrack);
        }
        await replaceCamTrackAcrossPeers(rawCamTrack);
        prevBlur?.destroy();
        broadcastMeta();
        emitState();
        return;
      }

      // Turn blur ON live via replaceTrack(blurredTrack) — zero SDP renegotiation.
      const opId = ++blurOpSeq;
      const targetRaw = rawCamTrack;
      blurEnabled = true;
      blurLoading = true;
      emitState();

      try {
        const createdBlur = await acquireBlurProcessor(targetRaw);
        if (disposed || opId !== blurOpSeq || !blurEnabled || rawCamTrack !== targetRaw) {
          createdBlur.destroy();
          return;
        }

        blurLoading = false;
        blurSession = createdBlur;
        const nextTrack = createdBlur.outputTrack;
        setTrackHint(nextTrack, 'motion');
        const oldActive = activeCamTrack;
        activeCamTrack = nextTrack;

        if (cameraStream) {
          if (oldActive) {
            cameraStream.removeTrack(oldActive);
          }
          cameraStream.addTrack(nextTrack);
        }

        await replaceCamTrackAcrossPeers(nextTrack);
        broadcastMeta();
        emitState();
      } catch {
        if (opId === blurOpSeq) {
          blurEnabled = false;
          blurLoading = false;
          emitState();
          options.onError?.('Unable to enable background blur on this device.');
        }
      }
    },

    async toggleScreenShare(): Promise<void> {
      if (disposed) return;
      if (screenTrack) {
        stopScreenInternal();
        return;
      }

      const acquireScreen =
        options.getDisplayMedia ??
        ((displayOpts?: DisplayMediaStreamOptions) =>
          navigator.mediaDevices.getDisplayMedia(displayOpts));

      try {
        const acquired = await acquireScreen({ video: true, audio: false });
        if (disposed) {
          acquired.getTracks().forEach((t) => t.stop());
          return;
        }
        const [track] = acquired.getVideoTracks();
        if (!track) {
          throw new Error('No screen video track returned');
        }
        setTrackHint(track, 'detail');
        screenStream = acquired;
        screenTrack = track;
        track.onended = () => {
          stopScreenInternal();
        };
        ensureConnectedToOnlinePeers();
        syncTracksToAllPeers();
        broadcastMeta();
        emitState();
      } catch (err) {
        options.onError?.(formatMediaError(err, 'screen'));
      }
    },

    stopAllMedia(): void {
      stopMicInternal(false);
      stopCamInternal(false);
      stopScreenInternal(false);
      broadcastMeta();
      emitState();
    },

    syncOnlinePeers(peerIds: string[]): void {
      if (disposed) return;
      const prevOnlinePeerIds = onlinePeerIds;
      onlinePeerIds = new Set(peerIds.filter((id) => id !== options.localClientId));

      for (const existingId of Array.from(peers.keys())) {
        if (prevOnlinePeerIds.has(existingId) && !onlinePeerIds.has(existingId)) {
          closePeer(existingId);
        }
      }

      ensureConnectedToOnlinePeers();
    },

    async handleSignal(from: string, rawPayload: unknown): Promise<void> {
      if (disposed || !rawPayload || typeof rawPayload !== 'object') return;
      const payload = rawPayload as RtcSignalPayload;
      const entry = getOrCreatePeer(from);

      if (payload.kind === 'meta') {
        entry.meta = payload.meta;
        emitState();
        return;
      }

      if (payload.kind === 'ice') {
        await applyIncomingIce(entry, payload.candidate);
        return;
      }

      if (payload.kind === 'ice-batch') {
        for (const candidate of payload.candidates) {
          await applyIncomingIce(entry, candidate);
        }
        return;
      }

      if (payload.kind === 'description') {
        entry.meta = payload.meta;
        const { description } = payload;

        const readyForOffer =
          !entry.makingOffer &&
          (entry.pc.signalingState === 'stable' || entry.isSettingRemoteAnswerPending);
        const offerCollision = description.type === 'offer' && !readyForOffer;

        entry.ignoreOffer = !entry.polite && offerCollision;
        if (entry.ignoreOffer) {
          emitState();
          return;
        }

        entry.isSettingRemoteAnswerPending = description.type === 'answer';
        try {
          await entry.pc.setRemoteDescription(description);
        } finally {
          entry.isSettingRemoteAnswerPending = false;
        }

        await flushPendingIce(entry);

        if (description.type === 'offer') {
          const answer = await entry.pc.createAnswer();
          await entry.pc.setLocalDescription(answer);
          if (entry.pc.localDescription) {
            options.sendSignal(from, {
              kind: 'description',
              description: entry.pc.localDescription,
              meta: getLocalMeta(),
            });
          }
        }

        emitState();
      }
    },

    destroy(): void {
      disposed = true;
      blurOpSeq++;
      blurSession?.destroy();
      blurSession = null;
      micTrack?.stop();
      rawCamTrack?.stop();
      if (activeCamTrack && activeCamTrack !== rawCamTrack) {
        activeCamTrack.stop();
      }
      screenTrack?.stop();
      micTrack = null;
      rawCamTrack = null;
      activeCamTrack = null;
      screenTrack = null;
      cameraStream = null;
      screenStream = null;
      for (const peerId of Array.from(peers.keys())) {
        closePeer(peerId);
      }
    },
  };
}

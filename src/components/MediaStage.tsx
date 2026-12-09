import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PeerInfo } from '../lib/nostrSync';
import type { LocalMediaState, RemotePeerMedia } from '../lib/rtcMesh';

function preloadBlurChunk() {
  void import('../lib/backgroundBlur').then((m) => m.preloadBackgroundBlurEngine()).catch(() => {});
}

export interface MediaControls {
  local: LocalMediaState;
  remotePeers: RemotePeerMedia[];
  mediaError: string | null;
  clearMediaError: () => void;
  toggleMic: () => Promise<void>;
  toggleCamera: () => Promise<void>;
  toggleBlur: () => Promise<void>;
  toggleScreenShare: () => Promise<void>;
  stopAllMedia: () => void;
}

interface MediaStageProps {
  localClientId: string;
  peers: PeerInfo[];
  activeSpeakerClientId: string | null;
  media: MediaControls;
}

function StreamVideo({
  stream,
  muted,
  mirrored,
  label,
  unlockEpoch,
  trackEpoch = 0,
  onAutoplayBlocked,
}: {
  stream: MediaStream | null;
  muted: boolean;
  mirrored?: boolean;
  label: string;
  unlockEpoch: number;
  trackEpoch?: number;
  onAutoplayBlocked?: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    el.srcObject = stream;
    if (!stream) return;

    el.muted = muted;
    void el.play().catch((err: unknown) => {
      if (!muted && err instanceof DOMException && err.name === 'NotAllowedError') {
        el.muted = true;
        onAutoplayBlocked?.();
        void el.play().catch(() => {});
      }
    });
  }, [stream, muted, unlockEpoch, trackEpoch, onAutoplayBlocked]);

  return (
    <video
      ref={videoRef}
      className={mirrored ? 'media-video mirrored' : 'media-video'}
      autoPlay
      playsInline
      muted={muted}
      aria-label={label}
    />
  );
}

function StreamAudio({
  stream,
  unlockEpoch,
  onAutoplayBlocked,
}: {
  stream: MediaStream | null;
  unlockEpoch: number;
  onAutoplayBlocked?: () => void;
}) {
  const audioRef = useRef<HTMLAudioElement>(null);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    el.srcObject = stream;
    if (!stream) return;

    el.muted = false;
    void el.play().catch((err: unknown) => {
      if (err instanceof DOMException && err.name === 'NotAllowedError') {
        el.muted = true;
        onAutoplayBlocked?.();
      }
    });
  }, [stream, unlockEpoch, onAutoplayBlocked]);

  return <audio ref={audioRef} autoPlay />;
}

export const MediaStage = memo(function MediaStage({
  localClientId,
  peers,
  activeSpeakerClientId,
  media,
}: MediaStageProps) {
  const [pinnedScreenOwner, setPinnedScreenOwner] = useState<string | null>(null);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [unlockEpoch, setUnlockEpoch] = useState(0);
  const screenBoxRef = useRef<HTMLDivElement>(null);

  const supportsDisplayMedia =
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function');

  const peerNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const peer of peers) {
      map.set(peer.clientId, peer.name);
    }
    return map;
  }, [peers]);

  const screenShares = useMemo(() => {
    const list: Array<{
      clientId: string;
      name: string;
      stream: MediaStream;
      isSelf: boolean;
    }> = [];

    if (media.local.screenEnabled && media.local.screenStream) {
      list.push({
        clientId: localClientId,
        name: `${peerNameById.get(localClientId) ?? 'You'} (you)`,
        stream: media.local.screenStream,
        isSelf: true,
      });
    }

    for (const remote of media.remotePeers) {
      if (remote.screenEnabled && remote.screenStream) {
        list.push({
          clientId: remote.clientId,
          name: peerNameById.get(remote.clientId) ?? 'Teammate',
          stream: remote.screenStream,
          isSelf: false,
        });
      }
    }

    return list;
  }, [localClientId, media.local, media.remotePeers, peerNameById]);

  const spotlightScreen = useMemo(() => {
    if (screenShares.length === 0) return null;
    if (pinnedScreenOwner) {
      const pinned = screenShares.find((s) => s.clientId === pinnedScreenOwner);
      if (pinned) return pinned;
    }
    if (activeSpeakerClientId) {
      const speakerScreen = screenShares.find((s) => s.clientId === activeSpeakerClientId);
      if (speakerScreen) return speakerScreen;
    }
    return screenShares.find((s) => !s.isSelf) ?? screenShares[0];
  }, [screenShares, pinnedScreenOwner, activeSpeakerClientId]);

  const participantTiles = useMemo(() => {
    const tiles: Array<{
      clientId: string;
      name: string;
      isSelf: boolean;
      micEnabled: boolean;
      camEnabled: boolean;
      stream: MediaStream | null;
      isSpeaking: boolean;
    }> = [];

    if (media.local.camEnabled || media.local.micEnabled) {
      tiles.push({
        clientId: localClientId,
        name: `${peerNameById.get(localClientId) ?? 'You'} (you)`,
        isSelf: true,
        micEnabled: media.local.micEnabled,
        camEnabled: media.local.camEnabled,
        stream: media.local.cameraStream,
        isSpeaking: activeSpeakerClientId === localClientId,
      });
    }

    for (const remote of media.remotePeers) {
      if (!remote.camEnabled && !remote.micEnabled) continue;
      tiles.push({
        clientId: remote.clientId,
        name: peerNameById.get(remote.clientId) ?? 'Teammate',
        isSelf: false,
        micEnabled: remote.micEnabled,
        camEnabled: remote.camEnabled,
        stream: remote.cameraStream,
        isSpeaking: activeSpeakerClientId === remote.clientId,
      });
    }

    return tiles;
  }, [localClientId, media.local, media.remotePeers, peerNameById, activeSpeakerClientId]);

  const hasAnyLocalMedia =
    media.local.micEnabled || media.local.camEnabled || media.local.screenEnabled;
  const hasStageContent = screenShares.length > 0 || participantTiles.length > 0;
  const localBlurEpoch = (media.local.blurEnabled ? 1 : 0) + (media.local.blurLoading ? 2 : 0);

  const handleAutoplayBlocked = useCallback(() => {
    setAutoplayBlocked(true);
  }, []);

  const handleUnlockAudio = () => {
    setAutoplayBlocked(false);
    setUnlockEpoch((prev) => prev + 1);
  };

  const handleFullscreen = () => {
    const el = screenBoxRef.current;
    if (!el || !document.fullscreenEnabled) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen();
    } else {
      void el.requestFullscreen().catch(() => {});
    }
  };

  return (
    <div className="media-section">
      <div className="media-toolbar">
        <div className="media-controls">
          <button
            type="button"
            className={
              media.local.micEnabled
                ? 'btn btn-media active micro-squish'
                : 'btn btn-secondary micro-squish'
            }
            aria-pressed={media.local.micEnabled}
            onClick={() => void media.toggleMic()}
          >
            <span className="material-symbols-outlined icon-sm" aria-hidden="true">
              {media.local.micEnabled ? 'mic' : 'mic_off'}
            </span>
            <span>Microphone</span>
            <span className="media-state-pill" aria-hidden="true">
              {media.local.micEnabled ? 'On' : 'Off'}
            </span>
          </button>

          <button
            type="button"
            className={
              media.local.camEnabled
                ? 'btn btn-media active micro-squish'
                : 'btn btn-secondary micro-squish'
            }
            aria-pressed={media.local.camEnabled}
            onClick={() => void media.toggleCamera()}
          >
            <span className="material-symbols-outlined icon-sm" aria-hidden="true">
              {media.local.camEnabled ? 'videocam' : 'videocam_off'}
            </span>
            <span>Camera</span>
            <span className="media-state-pill" aria-hidden="true">
              {media.local.camEnabled ? 'On' : 'Off'}
            </span>
          </button>

          <button
            type="button"
            className={
              media.local.blurEnabled
                ? 'btn btn-blur active micro-squish'
                : 'btn btn-secondary micro-squish'
            }
            aria-pressed={media.local.blurEnabled}
            onPointerEnter={preloadBlurChunk}
            onFocus={preloadBlurChunk}
            onClick={() => void media.toggleBlur()}
          >
            <span className="material-symbols-outlined icon-sm" aria-hidden="true">
              blur_on
            </span>
            <span>Background blur</span>
            <span className="media-state-pill" aria-hidden="true">
              {media.local.blurLoading ? 'Loading…' : media.local.blurEnabled ? 'On' : 'Off'}
            </span>
          </button>

          {supportsDisplayMedia && (
            <button
              type="button"
              className={
                media.local.screenEnabled
                  ? 'btn btn-media active micro-squish'
                  : 'btn btn-secondary micro-squish'
              }
              aria-pressed={media.local.screenEnabled}
              onClick={() => void media.toggleScreenShare()}
            >
              <span className="material-symbols-outlined icon-sm" aria-hidden="true">
                present_to_all
              </span>
              <span>Screen share</span>
              <span className="media-state-pill" aria-hidden="true">
                {media.local.screenEnabled ? 'Sharing' : 'Off'}
              </span>
            </button>
          )}
        </div>

        <div className="media-toolbar-right">
          {autoplayBlocked && (
            <button
              type="button"
              className="btn btn-primary btn-small micro-squish"
              onClick={handleUnlockAudio}
            >
              <span className="material-symbols-outlined icon-sm" aria-hidden="true">
                volume_up
              </span>
              <span>Unmute room audio</span>
            </button>
          )}
          {hasAnyLocalMedia && (
            <button
              type="button"
              className="btn btn-ghost btn-small micro-squish"
              onClick={media.stopAllMedia}
            >
              <span className="material-symbols-outlined icon-sm" aria-hidden="true">
                call_end
              </span>
              <span>Leave media</span>
            </button>
          )}
        </div>
      </div>

      {media.mediaError && (
        <div className="media-error" role="alert">
          <span>{media.mediaError}</span>
          <button
            type="button"
            className="notice-dismiss micro-squish"
            aria-label="Dismiss media error"
            onClick={media.clearMediaError}
          >
            <span className="material-symbols-outlined icon-sm" aria-hidden="true">
              close
            </span>
          </button>
        </div>
      )}

      {hasStageContent && (
        <div className="media-stage">
          {spotlightScreen && (
            <div ref={screenBoxRef} className="screen-spotlight">
              <div className="screen-spotlight-bar">
                <div className="screen-switchers">
                  <span className="screen-label">
                    Screen: <strong>{spotlightScreen.name}</strong>
                  </span>
                  {screenShares.length > 1 &&
                    screenShares.map((item) => (
                      <button
                        key={item.clientId}
                        type="button"
                        className={
                          item.clientId === spotlightScreen.clientId
                            ? 'btn btn-small btn-secondary'
                            : 'btn btn-small btn-ghost'
                        }
                        onClick={() => setPinnedScreenOwner(item.clientId)}
                      >
                        {item.name}
                      </button>
                    ))}
                </div>

                {typeof document !== 'undefined' && document.fullscreenEnabled && (
                  <button
                    type="button"
                    className="btn btn-small btn-ghost micro-squish"
                    onClick={handleFullscreen}
                  >
                    <span className="material-symbols-outlined icon-sm" aria-hidden="true">
                      fullscreen
                    </span>
                    <span>Fullscreen</span>
                  </button>
                )}
              </div>

              <div className="screen-frame">
                <StreamVideo
                  stream={spotlightScreen.stream}
                  muted={spotlightScreen.isSelf}
                  label={`Shared screen from ${spotlightScreen.name}`}
                  unlockEpoch={unlockEpoch}
                  onAutoplayBlocked={handleAutoplayBlocked}
                />
              </div>
            </div>
          )}

          {participantTiles.length > 0 && (
            <div className="video-grid">
              {participantTiles.map((tile) => (
                <div
                  key={tile.clientId}
                  className={tile.isSpeaking ? 'media-tile speaking' : 'media-tile'}
                >
                  {tile.camEnabled && tile.stream ? (
                    <StreamVideo
                      stream={tile.stream}
                      muted={tile.isSelf}
                      mirrored={tile.isSelf}
                      label={`Camera feed from ${tile.name}`}
                      unlockEpoch={unlockEpoch}
                      trackEpoch={tile.isSelf ? localBlurEpoch : 0}
                      onAutoplayBlocked={handleAutoplayBlocked}
                    />
                  ) : (
                    <div className="audio-only-tile">
                      <span className="avatar-badge" aria-hidden="true">
                        {tile.name.trim().slice(0, 1).toUpperCase()}
                      </span>
                      {!tile.isSelf && tile.stream && (
                        <StreamAudio
                          stream={tile.stream}
                          unlockEpoch={unlockEpoch}
                          onAutoplayBlocked={handleAutoplayBlocked}
                        />
                      )}
                    </div>
                  )}

                  <div className="media-tile-footer">
                    <span className="tile-name">{tile.name}</span>
                    <div className="tile-badges">
                      {tile.isSpeaking && <span className="tile-badge stick">Speaking</span>}
                      <span className={tile.micEnabled ? 'tile-badge mic-on' : 'tile-badge'}>
                        {tile.micEnabled ? 'Mic on' : 'Muted'}
                      </span>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
});

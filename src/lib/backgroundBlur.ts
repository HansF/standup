import type { ImageSegmenter } from '@mediapipe/tasks-vision';
import { createWebglBlurRenderer, smoothMaskEma } from './webglBlurRenderer';

export interface BackgroundBlurSession {
  outputTrack: MediaStreamTrack;
  mode: 'native' | 'webgl';
  destroy: () => void;
}

interface NativeBlurTrack extends MediaStreamTrack {
  getCapabilities: () => MediaTrackCapabilities & { backgroundBlur?: boolean[] };
}

let segmenterSingletonPromise: Promise<ImageSegmenter> | null = null;
let visionPreloadPromise: Promise<unknown> | null = null;

function resolveAssetBaseUrl(): string {
  // Resolve relative to current document URL so both '/' dev and './' subpath static hosts work.
  return new URL('./mediapipe/', window.location.href).href;
}

/**
 * Warms the lazy MediaPipe module chunk on button hover/focus without initializing WASM/GPU yet.
 */
export function preloadBackgroundBlurEngine(): void {
  if (!visionPreloadPromise) {
    visionPreloadPromise = import('@mediapipe/tasks-vision').catch(() => {
      visionPreloadPromise = null;
    });
  }
}

async function getSegmenter(): Promise<ImageSegmenter> {
  if (!segmenterSingletonPromise) {
    segmenterSingletonPromise = (async () => {
      const { FilesetResolver, ImageSegmenter } = await import('@mediapipe/tasks-vision');
      const base = resolveAssetBaseUrl();
      const vision = await FilesetResolver.forVisionTasks(`${base}wasm`);
      const modelAssetPath = `${base}selfie_segmenter_landscape.tflite`;

      try {
        return await ImageSegmenter.createFromOptions(vision, {
          baseOptions: { modelAssetPath, delegate: 'GPU' },
          runningMode: 'VIDEO',
          outputConfidenceMasks: true,
          outputCategoryMask: false,
        });
      } catch {
        // Fallback to CPU delegate when WebGL/GPU delegate is unavailable.
        return await ImageSegmenter.createFromOptions(vision, {
          baseOptions: { modelAssetPath, delegate: 'CPU' },
          runningMode: 'VIDEO',
          outputConfidenceMasks: true,
          outputCategoryMask: false,
        });
      }
    })().catch((err) => {
      segmenterSingletonPromise = null;
      throw err;
    });
  }
  return segmenterSingletonPromise;
}

async function tryNativeBackgroundBlur(
  rawTrack: MediaStreamTrack,
): Promise<BackgroundBlurSession | null> {
  try {
    const caps = (rawTrack as NativeBlurTrack).getCapabilities?.() as
      | (MediaTrackCapabilities & { backgroundBlur?: boolean[] })
      | undefined;
    if (!caps || !Array.isArray(caps.backgroundBlur) || !caps.backgroundBlur.includes(true)) {
      return null;
    }

    await rawTrack.applyConstraints({
      advanced: [{ backgroundBlur: true } as MediaTrackConstraintSet],
    });
    const settings = rawTrack.getSettings() as MediaTrackSettings & { backgroundBlur?: boolean };
    if (settings.backgroundBlur !== true) {
      return null;
    }

    return {
      outputTrack: rawTrack,
      mode: 'native',
      destroy: () => {
        if (rawTrack.readyState === 'live') {
          void rawTrack
            .applyConstraints({
              advanced: [{ backgroundBlur: false } as MediaTrackConstraintSet],
            })
            .catch(() => {});
        }
      },
    };
  } catch {
    return null;
  }
}

function createWorkerTicker(intervalMs: number, onTick: () => void): () => void {
  if (typeof Worker === 'undefined' || typeof Blob === 'undefined') {
    const id = window.setInterval(onTick, intervalMs);
    return () => window.clearInterval(id);
  }

  const blob = new Blob(
    [`const id = setInterval(() => postMessage(0), ${intervalMs}); self.onmessage = () => clearInterval(id);`],
    { type: 'application/javascript' },
  );
  const url = URL.createObjectURL(blob);
  const worker = new Worker(url);
  worker.onmessage = () => onTick();

  return () => {
    worker.terminate();
    URL.revokeObjectURL(url);
  };
}

/**
 * Creates a background-blurred video track from a raw camera track.
 * Uses native OS/NPU hardware blur when supported, otherwise lazy MediaPipe + WebGL2 shaders.
 */
export async function createBackgroundBlurSession(
  rawTrack: MediaStreamTrack,
): Promise<BackgroundBlurSession> {
  const nativeSession = await tryNativeBackgroundBlur(rawTrack);
  if (nativeSession) {
    return nativeSession;
  }

  const segmenter = await getSegmenter();
  const labels = segmenter.getLabels();
  const explicitSelfieIdx = labels.findIndex((l) => /selfie|person|foreground/i.test(l));

  const settings = rawTrack.getSettings();
  const width = settings.width && settings.width > 0 ? settings.width : 640;
  const height = settings.height && settings.height > 0 ? settings.height : 360;

  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.autoplay = true;
  video.srcObject = new MediaStream([rawTrack]);

  await video.play().catch(() => {});

  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth || width;
  canvas.height = video.videoHeight || height;

  const renderer = createWebglBlurRenderer(canvas);
  const capturedStream = canvas.captureStream(30);
  const [outputTrack] = capturedStream.getVideoTracks();
  if (!outputTrack) {
    renderer.destroy();
    throw new Error('Canvas captureStream did not produce a video track');
  }

  try {
    outputTrack.contentHint = 'motion';
  } catch {
    // contentHint may be read-only in older browsers.
  }

  let disposed = false;
  let busy = false;
  let frameCount = 0;
  let stride = 1;
  let emaInferenceMs = 0;
  let lastTimestampMs = 0;

  let prevMask: Uint8Array | null = null;
  let outMask: Uint8Array | null = null;
  let maskW = 0;
  let maskH = 0;
  let hasPrev = false;

  const stepFrame = () => {
    if (disposed || busy || rawTrack.readyState !== 'live') return;
    if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) return;

    busy = true;
    try {
      if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
      }

      if (frameCount % stride === 0) {
        const ts = Math.max(lastTimestampMs + 1, performance.now());
        lastTimestampMs = ts;
        const inferStart = performance.now();

        segmenter.segmentForVideo(video, ts, (result) => {
          const masks = result.confidenceMasks;
          if (!masks || masks.length === 0) return;

          const maskIndex =
            masks.length === 1
              ? 0
              : explicitSelfieIdx >= 0 && explicitSelfieIdx < masks.length
                ? explicitSelfieIdx
                : 1;
          const invert =
            masks.length === 1 &&
            labels.length > 0 &&
            /background/i.test(labels[0] ?? '') &&
            explicitSelfieIdx === -1;

          const mask = masks[maskIndex];
          const floatData = mask.getAsFloat32Array();
          const len = floatData.length;

          if (!prevMask || !outMask || prevMask.length !== len) {
            prevMask = new Uint8Array(len);
            outMask = new Uint8Array(len);
            hasPrev = false;
          }

          maskW = mask.width;
          maskH = mask.height;
          smoothMaskEma(floatData, prevMask, outMask, hasPrev, invert);
          prevMask.set(outMask);
          hasPrev = true;
        });

        const inferMs = performance.now() - inferStart;
        emaInferenceMs = emaInferenceMs === 0 ? inferMs : emaInferenceMs * 0.8 + inferMs * 0.2;
        stride = emaInferenceMs < 12 ? 1 : emaInferenceMs < 24 ? 2 : 3;
      }

      frameCount++;
      renderer.renderFrame(video, outMask, maskW, maskH);
    } catch {
      // Skip transient frame errors without tearing down the camera stream.
    } finally {
      busy = false;
    }
  };

  stepFrame();
  const stopTicker = createWorkerTicker(33, stepFrame);

  return {
    outputTrack,
    mode: 'webgl',
    destroy: () => {
      if (disposed) return;
      disposed = true;
      stopTicker();
      if (outputTrack.readyState === 'live') {
        outputTrack.stop();
      }
      video.pause();
      video.srcObject = null;
      renderer.destroy();
      prevMask = null;
      outMask = null;
    },
  };
}

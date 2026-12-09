/**
 * Applies temporal integer EMA smoothing (`~0.70 * curr + 0.30 * prev`) onto a uint8 mask buffer.
 * First-frame initialization sets `hasPrev = false` to copy directly without fade-in lag.
 */
export function smoothMaskEma(
  curr: Float32Array,
  prev: Uint8Array,
  out: Uint8Array,
  hasPrev: boolean,
  invert = false,
): void {
  const len = out.length;
  for (let i = 0; i < len; i++) {
    let v = curr[i];
    if (invert) v = 1 - v;
    if (v <= 0) v = 0;
    else if (v >= 1) v = 1;
    const currByte = (v * 255 + 0.5) | 0;
    out[i] = hasPrev ? (prev[i] * 77 + currByte * 179) >> 8 : currByte;
  }
}

export interface BlurRenderer {
  renderFrame: (
    source: TexImageSource & { videoWidth?: number; width?: number },
    maskBytes: Uint8Array | null,
    maskW: number,
    maskH: number,
  ) => void;
  destroy: () => void;
}

const VERT_SRC = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const BLUR_FRAG_SRC = `#version 300 es
precision mediump float;
uniform sampler2D u_tex;
uniform vec2 u_step;
in vec2 v_uv;
out vec4 fragColor;
void main() {
  vec4 acc = texture(u_tex, v_uv) * 0.2270270270;
  acc += texture(u_tex, v_uv + u_step * 1.3846153846) * 0.3162162162;
  acc += texture(u_tex, v_uv - u_step * 1.3846153846) * 0.3162162162;
  acc += texture(u_tex, v_uv + u_step * 3.2307692308) * 0.0702702703;
  acc += texture(u_tex, v_uv - u_step * 3.2307692308) * 0.0702702703;
  fragColor = acc;
}`;

const COMPOSITE_FRAG_SRC = `#version 300 es
precision mediump float;
uniform sampler2D u_video;
uniform sampler2D u_blur;
uniform sampler2D u_mask;
uniform int u_hasMask;
in vec2 v_uv;
out vec4 fragColor;
void main() {
  vec4 sharp = texture(u_video, v_uv);
  vec4 blurred = texture(u_blur, v_uv);
  if (u_hasMask == 0) {
    fragColor = blurred;
    return;
  }
  float m = texture(u_mask, v_uv).r;
  float alpha = smoothstep(0.32, 0.68, m);
  fragColor = vec4(mix(blurred.rgb, sharp.rgb, alpha), 1.0);
}`;

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('Unable to create WebGL shader');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader) || 'Shader compile error';
    gl.deleteShader(shader);
    throw new Error(info);
  }
  return shader;
}

function linkProgram(gl: WebGL2RenderingContext, vert: WebGLShader, fragSrc: string): WebGLProgram {
  const frag = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(frag);
    throw new Error('Unable to create WebGL program');
  }
  gl.attachShader(program, vert);
  gl.attachShader(program, frag);
  gl.linkProgram(program);
  gl.deleteShader(frag);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(program) || 'Program link error';
    gl.deleteProgram(program);
    throw new Error(info);
  }
  return program;
}

function createLinearTexture(gl: WebGL2RenderingContext): WebGLTexture {
  const tex = gl.createTexture();
  if (!tex) throw new Error('Unable to create WebGL texture');
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return tex;
}

function createWebgl2Renderer(canvas: HTMLCanvasElement): BlurRenderer | null {
  const gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: false,
    powerPreference: 'high-performance',
  });
  if (!gl) return null;

  let vertShader: WebGLShader | null = null;
  let blurProg: WebGLProgram | null = null;
  let compProg: WebGLProgram | null = null;

  try {
    vertShader = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    blurProg = linkProgram(gl, vertShader, BLUR_FRAG_SRC);
    compProg = linkProgram(gl, vertShader, COMPOSITE_FRAG_SRC);
  } catch {
    if (vertShader) gl.deleteShader(vertShader);
    if (blurProg) gl.deleteProgram(blurProg);
    if (compProg) gl.deleteProgram(compProg);
    return null;
  }

  gl.deleteShader(vertShader);

  const vao = gl.createVertexArray();
  const vbo = gl.createBuffer();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
    gl.STATIC_DRAW,
  );

  for (const prog of [blurProg, compProg]) {
    const loc = gl.getAttribLocation(prog, 'a_pos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  }

  const blurTexLoc = gl.getUniformLocation(blurProg, 'u_tex');
  const blurStepLoc = gl.getUniformLocation(blurProg, 'u_step');
  const compVideoLoc = gl.getUniformLocation(compProg, 'u_video');
  const compBlurLoc = gl.getUniformLocation(compProg, 'u_blur');
  const compMaskLoc = gl.getUniformLocation(compProg, 'u_mask');
  const compHasMaskLoc = gl.getUniformLocation(compProg, 'u_hasMask');

  const texVideo = createLinearTexture(gl);
  const texMask = createLinearTexture(gl);
  const texA = createLinearTexture(gl);
  const texB = createLinearTexture(gl);

  const fboA = gl.createFramebuffer();
  const fboB = gl.createFramebuffer();

  let allocBlurW = 0;
  let allocBlurH = 0;
  let allocMaskW = 0;
  let allocMaskH = 0;

  const ensureBlurFbos = (canvasW: number, canvasH: number) => {
    const bw = Math.max(64, Math.round(canvasW / 3));
    const bh = Math.max(36, Math.round(canvasH / 3));
    if (bw === allocBlurW && bh === allocBlurH) {
      return { bw, bh };
    }
    allocBlurW = bw;
    allocBlurH = bh;

    for (const [tex, fbo] of [
      [texA, fboA],
      [texB, fboB],
    ] as const) {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, bw, bh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { bw, bh };
  };

  return {
    renderFrame(source, maskBytes, maskW, maskH) {
      const w = canvas.width;
      const h = canvas.height;
      const { bw, bh } = ensureBlurFbos(w, h);

      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texVideo);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);

      const hasMask = Boolean(maskBytes && maskW > 0 && maskH > 0);
      if (hasMask && maskBytes) {
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, texMask);
        if (maskW !== allocMaskW || maskH !== allocMaskH) {
          allocMaskW = maskW;
          allocMaskH = maskH;
          gl.texImage2D(
            gl.TEXTURE_2D,
            0,
            gl.R8,
            maskW,
            maskH,
            0,
            gl.RED,
            gl.UNSIGNED_BYTE,
            maskBytes,
          );
        } else {
          gl.texSubImage2D(
            gl.TEXTURE_2D,
            0,
            0,
            0,
            maskW,
            maskH,
            gl.RED,
            gl.UNSIGNED_BYTE,
            maskBytes,
          );
        }
      }

      gl.bindVertexArray(vao);

      // Pass 1: horizontal Gaussian blur into 1/3-res fboA.
      gl.useProgram(blurProg);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fboA);
      gl.viewport(0, 0, bw, bh);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texVideo);
      gl.uniform1i(blurTexLoc, 0);
      gl.uniform2f(blurStepLoc, 1.5 / bw, 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      // Pass 2: vertical Gaussian blur into 1/3-res fboB.
      gl.bindFramebuffer(gl.FRAMEBUFFER, fboB);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texA);
      gl.uniform1i(blurTexLoc, 0);
      gl.uniform2f(blurStepLoc, 0, 1.5 / bh);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      // Pass 3: full-res composite onto output canvas.
      gl.useProgram(compProg);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, w, h);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texVideo);
      gl.uniform1i(compVideoLoc, 0);

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, texB);
      gl.uniform1i(compBlurLoc, 1);

      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, texMask);
      gl.uniform1i(compMaskLoc, 2);

      gl.uniform1i(compHasMaskLoc, hasMask ? 1 : 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    },

    destroy() {
      gl.deleteTexture(texVideo);
      gl.deleteTexture(texMask);
      gl.deleteTexture(texA);
      gl.deleteTexture(texB);
      gl.deleteFramebuffer(fboA);
      gl.deleteFramebuffer(fboB);
      gl.deleteBuffer(vbo);
      gl.deleteVertexArray(vao);
      gl.deleteProgram(blurProg);
      gl.deleteProgram(compProg);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    },
  };
}

function createCanvas2dFallbackRenderer(canvas: HTMLCanvasElement): BlurRenderer {
  const ctx = canvas.getContext('2d', { alpha: false });
  const maskCanvas = document.createElement('canvas');
  const maskCtx = maskCanvas.getContext('2d');
  const fgCanvas = document.createElement('canvas');
  const fgCtx = fgCanvas.getContext('2d');
  let maskImgData: ImageData | null = null;

  return {
    renderFrame(source, maskBytes, maskW, maskH) {
      if (!ctx) return;
      const w = canvas.width;
      const h = canvas.height;

      ctx.save();
      ctx.filter = 'blur(12px)';
      ctx.drawImage(source as CanvasImageSource, 0, 0, w, h);
      ctx.restore();

      if (!maskBytes || maskW <= 0 || maskH <= 0 || !maskCtx || !fgCtx) {
        return;
      }

      if (maskCanvas.width !== maskW || maskCanvas.height !== maskH) {
        maskCanvas.width = maskW;
        maskCanvas.height = maskH;
        maskImgData = maskCtx.createImageData(maskW, maskH);
      }
      if (fgCanvas.width !== w || fgCanvas.height !== h) {
        fgCanvas.width = w;
        fgCanvas.height = h;
      }

      if (maskImgData) {
        const data = maskImgData.data;
        for (let i = 0; i < maskBytes.length; i++) {
          const p = i * 4;
          data[p] = 255;
          data[p + 1] = 255;
          data[p + 2] = 255;
          data[p + 3] = maskBytes[i];
        }
        maskCtx.putImageData(maskImgData, 0, 0);
      }

      fgCtx.clearRect(0, 0, w, h);
      fgCtx.drawImage(source as CanvasImageSource, 0, 0, w, h);
      fgCtx.globalCompositeOperation = 'destination-in';
      fgCtx.drawImage(maskCanvas, 0, 0, w, h);
      fgCtx.globalCompositeOperation = 'source-over';

      ctx.drawImage(fgCanvas, 0, 0, w, h);
    },
    destroy() {
      maskImgData = null;
    },
  };
}

export function createWebglBlurRenderer(canvas: HTMLCanvasElement): BlurRenderer {
  return createWebgl2Renderer(canvas) ?? createCanvas2dFallbackRenderer(canvas);
}

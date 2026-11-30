/* Each illustrated figure supplies its own texture and proportions to the same mesh. */
window.createPetRig = function createPetRig(target, host, loadTexture) {
  const canvas = document.createElement('canvas');
  canvas.className = 'pet-rig';
  const resolution = () => Math.min(360, Math.max(180, Math.round(120 * devicePixelRatio)));
  canvas.width = canvas.height = resolution();
  const gl = canvas.getContext('webgl', { alpha: true, premultipliedAlpha: false, antialias: true });
  if (!gl) return () => {};

  const vertex = [
    'attribute vec2 uv;',
    'uniform vec4 motion;',
    'uniform float puff;',
    'varying vec2 imagePoint;',
    'void main() {',
    '  float phase = motion.x;',
    '  float stride = motion.y;',
    '  float bend = motion.z;',
    '  float breath = motion.w;',
    '  float forward = sin(phase);',
    '  float side = mix(-1.0, 1.0, smoothstep(0.49, 0.55, uv.x));',
    '  float leg = smoothstep(0.62 + 0.13 * puff, 0.94, uv.y);',
    '  float lift = max(0.0, cos(phase) * side);',
    '  float arm = smoothstep(0.13, 0.28, abs(uv.x - 0.52)) * smoothstep(0.49, 0.68, uv.y) * (1.0 - smoothstep(0.70, 0.76, uv.y));',
    '  float planted = 1.0 - leg;',
    '  float x = (uv.x - 0.5) * 0.667 + 0.5;',
    '  float y = uv.y * 0.97 + 0.028;',
    '  x += stride * forward * side * (leg * 0.103 - arm * 0.044);',
    '  y -= stride * (leg * lift * 0.067 + planted * (0.006 + 0.012 * abs(cos(phase))));',
    '  x += bend * (0.84 - uv.y);',
    '  y -= breath * planted * (0.34 + 0.66 * smoothstep(0.12, 0.48, uv.y));',
    '  imagePoint = uv;',
    '  gl_Position = vec4(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0);',
    '}',
  ].join('\n');
  const fragment = [
    'precision mediump float;',
    'uniform sampler2D art;',
    'varying vec2 imagePoint;',
    'void main() { gl_FragColor = texture2D(art, imagePoint); }',
  ].join('\n');

  const program = gl.createProgram();
  for (const [kind, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
    const shader = gl.createShader(kind);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return () => {};
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return () => {};
  gl.useProgram(program);

  const vertices = [];
  const elements = [];
  const columns = 16;
  const rows = 22;
  for (let y = 0; y <= rows; y++) {
    for (let x = 0; x <= columns; x++) {
      vertices.push(x / columns, y / rows);
      if (x < columns && y < rows) {
        const top = y * (columns + 1) + x;
        const bottom = top + columns + 1;
        elements.push(top, top + 1, bottom, top + 1, bottom + 1, bottom);
      }
    }
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), gl.STATIC_DRAW);
  const uv = gl.getAttribLocation(program, 'uv');
  gl.enableVertexAttribArray(uv);
  gl.vertexAttribPointer(uv, 2, gl.FLOAT, false, 0, 0);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(elements), gl.STATIC_DRAW);
  const uniform = gl.getUniformLocation(program, 'motion');
  const puff = gl.getUniformLocation(program, 'puff');
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.clearColor(0, 0, 0, 0);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  const poses = {
    idle: [0, 0, 0], walk: [1, 1.8, 0.022], run: [1.12, 3, 0.058],
    held: [0.25, 1.8, -0.038], fall: [0.10, 1.8, 0.035],
    listen: [0, 0, -0.024], thinking: [0, 0, 0.018], talk: [0, 0, 0.012],
    look: [0, 0, -0.022],
  };
  const images = new Map();
  let activeTexture;
  let lost = false;
  let frame;
  let sprite;
  let previous;
  let phase = 0;
  let stride = 0;
  let speed = 0;
  let bend = 0;
  let breath = 0;

  function preset() {
    return !lost && activeTexture && activeTexture === host.dataset.figure && !document.hidden && !target.hasAttribute('data-reduced') &&
      poses[target.dataset.pose];
  }

  function refreshTexture(kind) {
    if (lost || activeTexture === kind || !['puff', 'operator'].includes(kind)) return;
    const image = images.get(kind);
    if (image?.naturalWidth) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
      gl.uniform1f(puff, kind === 'puff' ? 1 : 0);
      activeTexture = kind;
    } else if (!image) {
      const art = new Image();
      images.set(kind, art);
      art.onload = refresh;
      // file: images are opaque origins in WebGL. Read the bundled texture through the scoped preload.
      void loadTexture(kind).then(encoded => { art.src = 'data:image/png;base64,' + encoded; }).catch(() => {});
    }
  }

  function refresh() {
    refreshTexture(host.dataset.figure);
    const active = preset();
    if (active) {
      const figure = host.querySelector('.figure');
      if (figure !== sprite) {
        target.removeAttribute('data-rig');
        sprite = figure;
        figure.append(canvas);
      }
      frame ??= requestAnimationFrame(draw);
    } else {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
      previous = undefined;
      stride = speed = bend = breath = 0;
      target.removeAttribute('data-rig');
    }
  }

  function draw(now) {
    frame = undefined;
    const pose = preset();
    if (!pose) {
      refresh();
      return;
    }
    const size = resolution();
    if (canvas.width !== size) {
      canvas.width = canvas.height = size;
      gl.viewport(0, 0, size, size);
    }
    const dt = previous === undefined ? 1 / 60 : Math.min(0.05, (now - previous) / 1000);
    previous = now;
    const mix = 1 - Math.exp(-dt * 13);
    const [nextStride, nextSpeed, nextBend] = pose;
    stride += (nextStride - stride) * mix;
    speed += (nextSpeed - speed) * mix;
    bend += (nextBend - bend) * mix;
    phase += speed * dt * 2 * Math.PI;
    const breathTarget = (Math.sin(now / 420) + 1) * (target.dataset.pose === 'talk' ? 0.009 : 0.005);
    breath += (breathTarget - breath) * mix;
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform4f(uniform, phase, stride, bend, breath);
    gl.drawElements(gl.TRIANGLES, elements.length, gl.UNSIGNED_SHORT, 0);
    target.setAttribute('data-rig', '');
    frame = requestAnimationFrame(draw);
  }

  canvas.addEventListener('webglcontextlost', () => { lost = true; refresh(); });
  document.addEventListener('visibilitychange', refresh);
  return refresh;
};

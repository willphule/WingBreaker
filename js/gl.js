// Real-3D renderer for flight mode, built on Three.js (js/vendor/three.js).
// The game logic in flight.js is untouched: this file only reads the Flight object each frame and
// draws the same world with a depth buffer, real lighting, shadows and bloom. The HUD, reticle and
// markers still go on the 2D canvas, which sits on top of this one.
// It is used for themes marked `gl: true` in flight.js. Press G in flight to swap between the two.
(function () {
  'use strict';
  const G = window.G;
  const U = G.U;
  const R = G.r3d;
  const MD = G.models;
  const T = window.THREE;

  const GL = (G.gl3d = { K: { PZ: 7, FAR: 165, GROUND: -7, SHIP_SC: 0.48, WEAPON_COL: {} }, r: null, failed: false });
  const PI = Math.PI;

  // ---------- Colour and hash helpers ----------
  const s2l = (v) => {
    v /= 255;
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  const linCache = new Map();
  // '#rrggbb' or [r, g, b] (0-255, sRGB) -> [r, g, b] linear floats.
  function lin(c) {
    if (typeof c !== 'string') return [s2l(c[0]), s2l(c[1]), s2l(c[2])];
    let v = linCache.get(c);
    if (!v) {
      const h = U.hex(c);
      v = [s2l(h[0]), s2l(h[1]), s2l(h[2])];
      linCache.set(c, v);
    }
    return v;
  }
  const WHITE = [1, 1, 1];
  // Stable 0..1 noise from three integers, so scenery keeps its shape as it scrolls.
  function hash(a, b, c) {
    let n = Math.imul(a | 0, 374761393) ^ Math.imul(b | 0, 668265263) ^ Math.imul(c | 0, 1274126177);
    n = Math.imul(n ^ (n >>> 13), 1103515245);
    return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
  }

  // ---------- Model conversion ----------
  // A models.js model -> two geometries: faces that take light, and faces that glow.
  const geoCache = new WeakMap();
  let library = null;
  function isLibrary(M) {
    if (!library) {
      library = new Set();
      for (const k in MD) {
        const v = MD[k];
        if (Array.isArray(v)) v.forEach((m) => library.add(m));
        else if (v && v.v) library.add(v);
      }
    }
    return library.has(M);
  }
  function makeGeo(pos, col) {
    if (!pos.length) return null;
    const g = new T.BufferGeometry();
    g.setAttribute('position', new T.Float32BufferAttribute(pos, 3));
    g.setAttribute('color', new T.Float32BufferAttribute(col, 3));
    g.computeVertexNormals();
    return g;
  }
  function modelGeo(M, keep) {
    let e = geoCache.get(M);
    if (e) return e;
    const lp = [], lc = [], ep = [], ec = [];
    for (const f of M.f) {
      const c = lin(f.c);
      const P = f.e ? ep : lp, C = f.e ? ec : lc;
      for (let k = 1; k < f.i.length - 1; k++) {
        for (const idx of [f.i[0], f.i[k], f.i[k + 1]]) {
          const v = M.v[idx];
          P.push(v[0], v[1], v[2]);
          C.push(c[0], c[1], c[2]);
        }
      }
    }
    e = { lit: makeGeo(lp, lc), em: makeGeo(ep, ec), keep: keep || isLibrary(M) };
    geoCache.set(M, e);
    return e;
  }

  // ---------- Sprite batch: every glow, streak, ring, smoke puff and bit of debris in one draw call ----------
  const SHAPE = { GLOW: 0, STREAK: 1, RING: 2, SMOKE: 3, SOLID: 4, DISC: 5 };
  const BATCH_VS = `
    attribute vec4 tint;
    attribute vec2 shape;
    varying vec2 vUv; varying vec4 vCol; varying vec2 vSh;
    void main() {
      vUv = uv; vCol = tint; vSh = shape;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }`;
  const BATCH_FS = `
    varying vec2 vUv; varying vec4 vCol; varying vec2 vSh;
    void main() {
      float s = vSh.x; vec3 c = vCol.rgb; float a = vCol.a; float d = length(vUv); vec4 o;
      if (s < 0.5) {
        float body = pow(max(0.0, 1.0 - d), 2.3);
        float core = smoothstep(0.34, 0.0, d);
        o = vec4((c * body * 1.2 + vec3(1.0) * core * 0.6) * a, 0.0);
      } else if (s < 1.5) {
        float w = max(0.0, 1.0 - abs(vUv.x));
        float k = w * w * mix(0.15, 1.0, vUv.y);
        o = vec4((c * 1.5 + vec3(0.8) * w * w * w) * k * a, 0.0);
      } else if (s < 2.5) {
        float t = vSh.y;
        float band = smoothstep(t, 0.0, abs(d - (1.0 - t)));
        o = vec4(c * band * band * 1.25 * a, 0.0);
      } else if (s < 3.5) {
        float al = a * smoothstep(1.0, 0.3, d);
        o = vec4(c * al, al);
      } else if (s < 4.5) {
        o = vec4(c * a, a);
      } else {
        float al = a * smoothstep(1.0, 0.75, d);
        o = vec4(c * al, al);
      }
      gl_FragColor = o;
    }`;

  class Batch {
    constructor(max) {
      this.max = max;
      this.n = 0;
      this.pos = new Float32Array(max * 12);
      this.uv = new Float32Array(max * 8);
      this.tint = new Float32Array(max * 16);
      this.shape = new Float32Array(max * 8);
      const idx = new Uint16Array(max * 6);
      for (let i = 0; i < max; i++) idx.set([i * 4, i * 4 + 1, i * 4 + 2, i * 4, i * 4 + 2, i * 4 + 3], i * 6);
      const g = (this.geo = new T.BufferGeometry());
      const dyn = (arr, n) => {
        const a = new T.BufferAttribute(arr, n);
        a.setUsage(T.DynamicDrawUsage);
        return a;
      };
      g.setAttribute('position', (this.aPos = dyn(this.pos, 3)));
      g.setAttribute('uv', (this.aUv = dyn(this.uv, 2)));
      g.setAttribute('tint', (this.aTint = dyn(this.tint, 4)));
      g.setAttribute('shape', (this.aShape = dyn(this.shape, 2)));
      g.setIndex(new T.BufferAttribute(idx, 1));
      const m = new T.ShaderMaterial({
        vertexShader: BATCH_VS, fragmentShader: BATCH_FS, transparent: true, depthWrite: false, side: T.DoubleSide,
        blending: T.CustomBlending, blendSrc: T.OneFactor, blendDst: T.OneMinusSrcAlphaFactor, blendSrcAlpha: T.OneFactor, blendDstAlpha: T.OneMinusSrcAlphaFactor,
      });
      this.mesh = new T.Mesh(g, m);
      this.mesh.frustumCulled = false;
      this.mesh.renderOrder = 10;
    }
    begin() {
      this.n = 0;
    }
    // Four corners (x, y, z, u, v each), one colour, one shape.
    put(ax, ay, az, au, av, bx, by, bz, bu, bv, cx, cy, cz, cu, cv, dx, dy, dz, du, dv, col, alpha, shape, param) {
      const i = this.n;
      if (i >= this.max) return;
      this.n++;
      const p = this.pos, u = this.uv, t = this.tint, s = this.shape;
      let o = i * 12;
      p[o] = ax; p[o + 1] = ay; p[o + 2] = az; p[o + 3] = bx; p[o + 4] = by; p[o + 5] = bz;
      p[o + 6] = cx; p[o + 7] = cy; p[o + 8] = cz; p[o + 9] = dx; p[o + 10] = dy; p[o + 11] = dz;
      o = i * 8;
      u[o] = au; u[o + 1] = av; u[o + 2] = bu; u[o + 3] = bv; u[o + 4] = cu; u[o + 5] = cv; u[o + 6] = du; u[o + 7] = dv;
      for (let k = 0; k < 4; k++) {
        s[o + k * 2] = shape;
        s[o + k * 2 + 1] = param || 0;
      }
      o = i * 16;
      for (let k = 0; k < 4; k++) {
        t[o + k * 4] = col[0]; t[o + k * 4 + 1] = col[1]; t[o + k * 4 + 2] = col[2]; t[o + k * 4 + 3] = alpha;
      }
    }
    // A camera-facing quad. The camera never pitches or yaws, so "facing" is simply the XY plane.
    quad(x, y, z, hw, hh, col, alpha, shape, param) {
      this.put(x - hw, y - hh, z, -1, -1, x + hw, y - hh, z, 1, -1, x + hw, y + hh, z, 1, 1, x - hw, y + hh, z, -1, 1, col, alpha, shape, param);
    }
    end() {
      const n = this.n;
      this.geo.setDrawRange(0, n * 6);
      for (const [a, k] of [[this.aPos, 12], [this.aUv, 8], [this.aTint, 16], [this.aShape, 8]]) {
        a.clearUpdateRanges();
        a.addUpdateRange(0, n * k);
        a.needsUpdate = true;
      }
    }
  }

  // ---------- Post-processing: bloom, vignette, output ----------
  const POST_VS = 'varying vec2 vUv; void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }';
  const BRIGHT_FS = `
    uniform sampler2D tSrc; uniform vec2 texel; uniform float threshold; varying vec2 vUv;
    void main() {
      vec3 c = (texture2D(tSrc, vUv + texel * vec2(-0.5, -0.5)).rgb + texture2D(tSrc, vUv + texel * vec2(0.5, -0.5)).rgb
              + texture2D(tSrc, vUv + texel * vec2(-0.5, 0.5)).rgb + texture2D(tSrc, vUv + texel * vec2(0.5, 0.5)).rgb) * 0.25;
      c = min(c, vec3(12.0));
      float l = max(c.r, max(c.g, c.b));
      gl_FragColor = vec4(c * smoothstep(threshold, threshold + 0.6, l), 1.0);
    }`;
  const BLUR_FS = `
    uniform sampler2D tSrc; uniform vec2 dir; varying vec2 vUv;
    void main() {
      vec3 c = texture2D(tSrc, vUv).rgb * 0.227027;
      c += (texture2D(tSrc, vUv + dir * 1.384615).rgb + texture2D(tSrc, vUv - dir * 1.384615).rgb) * 0.316216;
      c += (texture2D(tSrc, vUv + dir * 3.230769).rgb + texture2D(tSrc, vUv - dir * 3.230769).rgb) * 0.070270;
      gl_FragColor = vec4(c, 1.0);
    }`;
  const FINAL_FS = `
    uniform sampler2D tScene; uniform sampler2D tB1; uniform sampler2D tB2; uniform sampler2D tB3;
    uniform float bloom; uniform float vignette; uniform vec3 tint; uniform float tintAmt; varying vec2 vUv;
    void main() {
      vec3 c = texture2D(tScene, vUv).rgb;
      vec3 b = texture2D(tB1, vUv).rgb * 0.5 + texture2D(tB2, vUv).rgb * 0.45 + texture2D(tB3, vUv).rgb * 0.4;
      c += b * bloom;
      c = mix(c, c * tint, tintAmt);
      vec2 q = vUv - 0.5;
      c *= 1.0 - dot(q, q) * vignette;
      // Roll highlights off softly instead of clipping them.
      c = mix(c, 1.0 - exp(-c * 1.15), smoothstep(0.6, 1.6, c));
      c = max(c, 0.0);
      c = mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
      float n = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
      gl_FragColor = vec4(c + (n - 0.5) / 255.0, 1.0);
    }`;

  class Post {
    constructor(renderer) {
      this.r = renderer;
      const tri = new T.BufferGeometry();
      tri.setAttribute('position', new T.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
      this.mesh = new T.Mesh(tri, null);
      this.mesh.frustumCulled = false;
      this.scene = new T.Scene();
      this.scene.add(this.mesh);
      this.cam = new T.Camera();
      const mat = (fs, uniforms) => new T.ShaderMaterial({ vertexShader: POST_VS, fragmentShader: fs, uniforms, depthTest: false, depthWrite: false });
      this.bright = mat(BRIGHT_FS, { tSrc: { value: null }, texel: { value: new T.Vector2() }, threshold: { value: 0.95 } });
      this.blur = mat(BLUR_FS, { tSrc: { value: null }, dir: { value: new T.Vector2() } });
      this.final = mat(FINAL_FS, { tScene: { value: null }, tB1: { value: null }, tB2: { value: null }, tB3: { value: null }, bloom: { value: 0.9 }, vignette: { value: 0.55 }, tint: { value: new T.Vector3(1, 1, 1) }, tintAmt: { value: 0 } });
      this.w = 0;
      this.h = 0;
    }
    resize(w, h) {
      if (w === this.w && h === this.h) return;
      this.w = w;
      this.h = h;
      for (const t of this.targets || []) t.dispose();
      const rt = (ww, hh, opts) => new T.WebGLRenderTarget(Math.max(2, ww | 0), Math.max(2, hh | 0), Object.assign({ type: T.HalfFloatType, depthBuffer: false, minFilter: T.LinearFilter, magFilter: T.LinearFilter }, opts));
      this.sceneRT = rt(w, h, { depthBuffer: true, samples: 4 });
      this.lv = [2, 4, 8].map((d) => [rt(w / d, h / d), rt(w / d, h / d)]);
      this.targets = [this.sceneRT, ...this.lv.flat()];
    }
    pass(material, target) {
      this.mesh.material = material;
      this.r.setRenderTarget(target);
      this.r.render(this.scene, this.cam);
    }
    run(bloom, tint, tintAmt) {
      const lv = this.lv;
      this.bright.uniforms.tSrc.value = this.sceneRT.texture;
      this.bright.uniforms.texel.value.set(1 / this.w, 1 / this.h);
      this.pass(this.bright, lv[0][0]);
      let src = lv[0][0];
      for (let i = 0; i < lv.length; i++) {
        const [a, b] = lv[i];
        // Horizontal then vertical; each level starts from the level above, so the glow widens.
        this.blur.uniforms.tSrc.value = src.texture;
        this.blur.uniforms.dir.value.set(1 / a.width, 0);
        this.pass(this.blur, b);
        this.blur.uniforms.tSrc.value = b.texture;
        this.blur.uniforms.dir.value.set(0, 1 / a.height);
        this.pass(this.blur, a);
        src = a;
      }
      const u = this.final.uniforms;
      u.tScene.value = this.sceneRT.texture;
      u.tB1.value = lv[0][0].texture;
      u.tB2.value = lv[1][0].texture;
      u.tB3.value = lv[2][0].texture;
      u.bloom.value = bloom;
      u.tint.value.set(tint[0], tint[1], tint[2]);
      u.tintAmt.value = tintAmt;
      this.pass(this.final, null);
    }
  }

  // ---------- The renderer ----------
  const GROUND_BAND = 10, GROUND_CELL = 8, GROUND_ROWS = 42, GROUND_COLS = 26, GROUND_BACK = 2;
  const WALL_STEP = 6, WALL_SEGS = 72, WALL_BACK = 3, WALL_PTS = 9;

  class Renderer {
    constructor() {
      const K = GL.K;
      const canvas = (this.canvas = document.createElement('canvas'));
      canvas.id = 'gl';
      canvas.style.display = 'none';
      G.canvas.parentNode.insertBefore(canvas, G.canvas);
      const r = (this.r = new T.WebGLRenderer({ canvas, antialias: false, alpha: false, powerPreference: 'high-performance' }));
      if (!r.capabilities.isWebGL2) throw new Error('WebGL 2 is not available');
      r.setPixelRatio(1);
      r.shadowMap.enabled = true;
      this.post = new Post(r);
      this.cam = new T.PerspectiveCamera(60, 16 / 9, 0.5, 2000);
      this.cam.matrixAutoUpdate = true;
      this.scene = new T.Scene();
      // Game space is x right, y up, z forward (left-handed). Mirroring z here lets everything below
      // use game coordinates and the game's own rotation order unchanged.
      this.root = new T.Group();
      this.root.scale.z = -1;
      this.scene.add(this.root);
      this.theme = null;
      this.themeObjs = [];
      this.objs = new Map();
      this.frame = 0;
      this.w = 0;
      this.h = 0;
      this.m1 = new T.Matrix4();
      this.m2 = new T.Matrix4();

      const lit = { vertexColors: true, flatShading: true, side: T.DoubleSide };
      this.matLit = new T.MeshLambertMaterial(lit);
      this.matFlash = new T.MeshLambertMaterial(Object.assign({ color: 0x555555, emissive: 0xffffff, emissiveIntensity: 1.1 }, lit));
      this.matFlashLo = new T.MeshLambertMaterial(Object.assign({ color: 0x999999, emissive: 0xffffff, emissiveIntensity: 0.5 }, lit));
      this.matEm = new T.MeshBasicMaterial({ vertexColors: true, side: T.DoubleSide, color: new T.Color(1.9, 1.9, 1.9) });

      // Two batches: smoke and solid bits blend over what is behind them and are drawn first,
      // far to near; everything that adds light (glows, streaks, rings) goes on top in any order.
      this.batch = new Batch(6000);
      this.batchA = new Batch(2500);
      this.batchA.mesh.renderOrder = 9;
      this.root.add(this.batchA.mesh, this.batch.mesh);
      this.alpha = [];

      // Blast and muzzle lights: a fixed pool, so the shaders never need recompiling mid-fight.
      this.lights = [0, 1, 2, 3].map(() => {
        const l = new T.PointLight(0xffffff, 0, 80, 2);
        this.root.add(l);
        return l;
      });

      // Shared pieces for rings and pickups.
      this.ringGeo = new T.TorusGeometry(1, 0.055, 8, 56);
      const glowMat = (hex, k) => {
        const c = lin(hex);
        return new T.MeshBasicMaterial({ color: new T.Color(c[0] * k, c[1] * k, c[2] * k), fog: false });
      };
      this.ringMat = { blue: glowMat('#5fd4ff', 2.6), gold: glowMat('#ffd37a', 2.6), dim: new T.MeshBasicMaterial({ color: 0x4a5a6a, transparent: true, opacity: 0.35 }) };
      const cross = new T.BufferGeometry();
      {
        const a = new T.BoxGeometry(0.4, 1.2, 0.4).toNonIndexed(), b = new T.BoxGeometry(1.2, 0.4, 0.4).toNonIndexed();
        const pos = new Float32Array(a.attributes.position.array.length * 2);
        pos.set(a.attributes.position.array, 0);
        pos.set(b.attributes.position.array, a.attributes.position.array.length);
        cross.setAttribute('position', new T.BufferAttribute(pos, 3));
      }
      this.pickup = {
        scrap: { geo: new T.BoxGeometry(0.7, 0.7, 0.7), mat: glowMat('#ffd37a', 2.2), s: 0.5, col: '#ffd37a' },
        ammo: { geo: new T.BoxGeometry(0.7, 0.7, 0.7), mat: glowMat('#ffb347', 2.2), s: 1.1, col: '#ffb347' },
        repair: { geo: cross, mat: glowMat('#6fe39a', 2.2), s: 1.1, col: '#6fe39a' },
        cache: { geo: new T.OctahedronGeometry(0.75), mat: glowMat('#c77dff', 2.4), s: 1.1, col: '#c77dff' },
      };
      this.K = K;
    }

    // ----- Scenery for one theme -----
    setTheme(th) {
      if (this.theme === th) return;
      this.theme = th;
      for (const o of this.themeObjs) {
        o.parent.remove(o);
        if (o.geometry) o.geometry.dispose();
        if (o.material && o.material.map) o.material.map.dispose();
        if (o.material) o.material.dispose();
        if (o.dispose) o.dispose();
      }
      this.themeObjs = [];
      const K = this.K;
      const keep = (o, parent) => {
        (parent || this.root).add(o);
        this.themeObjs.push(o);
        return o;
      };
      const fog = new T.Color(th.fog);
      this.scene.fog = new T.Fog(fog, th.fogStart, K.FAR);
      this.scene.background = fog;
      this.gy = th.groundY || K.GROUND;

      // Light. The sun sits ahead and to the right, where the sky shows it, so shadows reach back
      // toward the player. A soft fill from behind the camera keeps the near faces readable.
      const sunCol = new T.Color(th.sun || '#ffffff');
      const hemi = keep(new T.HemisphereLight(new T.Color(th.sky[1]).lerp(new T.Color('#ffffff'), 0.55), new T.Color(th.ground ? th.ground[0] : th.fog), PI * 0.5), this.scene);
      hemi.position.set(0, 1, 0);
      const sun = keep(new T.DirectionalLight(sunCol, PI * 0.95), this.scene);
      const dir = new T.Vector3(0.42, 0.78, 0.46).normalize();
      const centre = new T.Vector3(0, 2, 72);
      sun.position.set(centre.x + dir.x * 160, centre.y + dir.y * 160, -(centre.z + dir.z * 160));
      sun.target.position.set(centre.x, centre.y, -centre.z);
      keep(sun.target, this.scene);
      sun.castShadow = true;
      sun.shadow.mapSize.set(2048, 2048);
      const sc = sun.shadow.camera;
      sc.left = -105; sc.right = 105; sc.top = 105; sc.bottom = -105; sc.near = 10; sc.far = 400;
      sc.updateProjectionMatrix();
      sun.shadow.bias = -0.0006;
      sun.shadow.normalBias = 0.06;
      const fill = keep(new T.DirectionalLight(new T.Color('#d6dcff'), PI * 0.42), this.scene);
      fill.position.set(-30, 45, 80);

      this.buildSky(th, keep);
      if (th.ground) this.buildGround(th, keep);
      if (th.walls) this.buildWalls(th, keep);
      this.groundK = null;
      this.wallK = null;
    }

    buildSky(th, keep) {
      // A painted backdrop far behind everything: sky gradient, sun haze and two rows of distant buttes.
      const W = 2048, H = 1024, X0 = -2400, X1 = 2400, YB = -260, YT = 1140, Z = 1000;
      const c = document.createElement('canvas');
      c.width = W;
      c.height = H;
      const g = c.getContext('2d');
      const py = (y) => H - ((y - YB) / (YT - YB)) * H;
      const px = (x) => ((x - X0) / (X1 - X0)) * W;
      const grd = g.createLinearGradient(0, py(980), 0, py(-20));
      grd.addColorStop(0, th.sky[0]);
      grd.addColorStop(0.6, th.sky[1]);
      grd.addColorStop(1, th.sky[2]);
      g.fillStyle = grd;
      g.fillRect(0, 0, W, H);
      const sun = { x: 430, y: 175, r: 80 };
      if (th.sun) {
        const sx = px(sun.x), sy = py(sun.y);
        const hz = g.createRadialGradient(sx, sy, 0, sx, sy, 420);
        hz.addColorStop(0, U.rgb(U.hex(th.sunGlow || '#ffb070'), 1, 0.75));
        hz.addColorStop(0.35, U.rgb(U.hex(th.sunGlow || '#ffb070'), 1, 0.28));
        hz.addColorStop(1, U.rgb(U.hex(th.sunGlow || '#ffb070'), 1, 0));
        g.globalCompositeOperation = 'lighter';
        g.fillStyle = hz;
        g.fillRect(0, 0, W, H);
        g.globalCompositeOperation = 'source-over';
      }
      const fog = U.hex(th.fog);
      const rock = U.hex((th.wallCols || ['#8a4a30'])[0]);
      if (th.walls) {
        // Far row is nearly the haze colour, the near row a little darker.
        for (const [mixT, hMin, hMax, seed] of [[0.14, 30, 120, 1], [0.3, 16, 80, 2]]) {
          g.fillStyle = U.rgb(U.mix(fog, rock, mixT));
          let x = X0;
          let i = 0;
          while (x < X1) {
            const w = 70 + hash(i, seed, 3) * 260, gap = hash(i, seed, 5) * 240;
            const h = hMin + hash(i, seed, 7) * (hMax - hMin);
            const sl = 8 + hash(i, seed, 9) * 26;
            g.beginPath();
            g.moveTo(px(x - sl), py(-4));
            g.lineTo(px(x), py(h * 0.55));
            g.lineTo(px(x + sl * 0.3), py(h));
            g.lineTo(px(x + w - sl * 0.3), py(h * (0.9 + hash(i, seed, 11) * 0.1)));
            g.lineTo(px(x + w), py(h * 0.5));
            g.lineTo(px(x + w + sl), py(-4));
            g.closePath();
            g.fill();
            x += w + gap;
            i++;
          }
        }
      }
      g.fillStyle = th.fog;
      g.fillRect(0, py(0) - 1, W, H);
      const tex = new T.CanvasTexture(c);
      tex.colorSpace = T.SRGBColorSpace;
      tex.anisotropy = 4;
      const sky = keep(new T.Mesh(new T.PlaneGeometry(X1 - X0, YT - YB), new T.MeshBasicMaterial({ map: tex, fog: false, depthWrite: false, side: T.DoubleSide })));
      sky.position.set((X0 + X1) / 2, (YB + YT) / 2, Z);
      sky.renderOrder = -10;
      sky.frustumCulled = false;
      if (th.sun) {
        // The sun's disc is drawn brighter than white, so the bloom gives it a real halo.
        const sc = lin(th.sun);
        const disc = keep(new T.Mesh(new T.CircleGeometry(sun.r, 40), new T.MeshBasicMaterial({ color: new T.Color(sc[0] * 3.2, sc[1] * 3.2, sc[2] * 3.2), fog: false, depthWrite: false, side: T.DoubleSide })));
        disc.position.set(sun.x, sun.y, Z - 2);
        disc.renderOrder = -9;
      }
    }

    buildGround(th, keep) {
      const n = GROUND_ROWS * GROUND_COLS;
      const pos = new Float32Array(n * 18), col = new Float32Array(n * 18);
      const x0 = -(GROUND_COLS * GROUND_CELL) / 2;
      let o = 0;
      for (let r = 0; r < GROUND_ROWS; r++) {
        for (let c = 0; c < GROUND_COLS; c++) {
          const xa = x0 + c * GROUND_CELL, xb = xa + GROUND_CELL, za = (r - GROUND_BACK) * GROUND_BAND, zb = za + GROUND_BAND;
          for (const [x, z] of [[xa, za], [xb, za], [xb, zb], [xa, za], [xb, zb], [xa, zb]]) {
            pos[o++] = x; pos[o++] = 0; pos[o++] = z;
          }
        }
      }
      const g = new T.BufferGeometry();
      g.setAttribute('position', new T.BufferAttribute(pos, 3));
      g.setAttribute('color', new T.BufferAttribute(col, 3));
      g.computeVertexNormals();
      this.ground = keep(new T.Mesh(g, this.matLit));
      this.ground.receiveShadow = true;
      this.ground.frustumCulled = false;
      this.ground.position.y = this.gy;
      this.groundCols = th.ground.map((c) => lin(c));
      // Loose rocks on the floor, well under the flight box, for a sense of speed and scale.
      const rg = new T.IcosahedronGeometry(1, 0);
      this.rockN = GROUND_ROWS * 3;
      this.rocks = keep(new T.InstancedMesh(rg, new T.MeshLambertMaterial({ flatShading: true }), this.rockN));
      this.rocks.castShadow = true;
      this.rocks.receiveShadow = true;
      this.rocks.frustumCulled = false;
      this.rockCols = (th.wallCols || ['#8a4a30', '#9c5737', '#7a3f2a']).map((c) => lin(c));
    }

    updateGround(dist) {
      const k0 = Math.floor(dist / GROUND_BAND);
      const off = dist - k0 * GROUND_BAND;
      this.ground.position.z = -off;
      this.rocks.position.z = -off;
      if (k0 === this.groundK) return;
      this.groundK = k0;
      const col = this.ground.geometry.attributes.color.array;
      let o = 0;
      for (let r = 0; r < GROUND_ROWS; r++) {
        const k = k0 + r - GROUND_BACK;
        const base = this.groundCols[((k % 2) + 2) % 2];
        for (let c = 0; c < GROUND_COLS; c++) {
          const j = 0.9 + hash(k, c, 1) * 0.2;
          for (let v = 0; v < 6; v++) {
            col[o++] = base[0] * j; col[o++] = base[1] * j; col[o++] = base[2] * j;
          }
        }
      }
      this.ground.geometry.attributes.color.needsUpdate = true;
      const m = this.m1, q = new T.Quaternion(), e = new T.Euler(), s = new T.Vector3(), p = new T.Vector3(), cc = new T.Color();
      let i = 0;
      for (let r = 0; r < GROUND_ROWS; r++) {
        const k = k0 + r - GROUND_BACK;
        for (let j = 0; j < 3; j++) {
          const sz = 0.25 + hash(k, j, 21) * hash(k, j, 22) * 1.3;
          p.set((hash(k, j, 23) * 2 - 1) * 19, this.gy + sz * 0.25, (r - GROUND_BACK + hash(k, j, 24)) * GROUND_BAND);
          e.set(hash(k, j, 25) * 6, hash(k, j, 26) * 6, hash(k, j, 27) * 6);
          q.setFromEuler(e);
          s.set(sz * (0.8 + hash(k, j, 28) * 0.9), sz * 0.7, sz * (0.8 + hash(k, j, 29) * 0.9));
          m.compose(p, q, s);
          this.rocks.setMatrixAt(i, m);
          const rc = this.rockCols[(hash(k, j, 30) * this.rockCols.length) | 0];
          cc.setRGB(rc[0], rc[1], rc[2]);
          this.rocks.setColorAt(i, cc);
          i++;
        }
      }
      this.rocks.instanceMatrix.needsUpdate = true;
      if (this.rocks.instanceColor) this.rocks.instanceColor.needsUpdate = true;
    }

    buildWalls(th, keep) {
      const rows = WALL_SEGS + 1;
      const nv = rows * WALL_PTS * 2;
      const idx = [];
      for (let side = 0; side < 2; side++) {
        const b = side * rows * WALL_PTS;
        for (let j = 0; j < WALL_SEGS; j++) {
          for (let i = 0; i < WALL_PTS - 1; i++) {
            const a = b + j * WALL_PTS + i, c = a + WALL_PTS;
            idx.push(a, c, c + 1, a, c + 1, a + 1);
          }
        }
      }
      const g = new T.BufferGeometry();
      g.setAttribute('position', new T.BufferAttribute(new Float32Array(nv * 3), 3));
      g.setAttribute('color', new T.BufferAttribute(new Float32Array(nv * 3), 3));
      g.setAttribute('normal', new T.BufferAttribute(new Float32Array(nv * 3).fill(0.577), 3));
      g.setIndex(idx);
      this.walls = keep(new T.Mesh(g, this.matLit));
      this.walls.castShadow = true;
      this.walls.receiveShadow = true;
      this.walls.frustumCulled = false;
      const cols = (th.wallCols || ['#8a4a30', '#9c5737', '#7a3f2a']).map((c) => lin(c));
      const top = lin(U.mix(U.hex(th.ground ? th.ground[0] : th.fog), [255, 255, 255], 0.12));
      // Strata from the floor up: scree, three rock bands with a ledge between each, then the mesa top.
      this.wallBands = [cols[2], cols[0], cols[0], cols[1], cols[1], cols[2], cols[0], top, top];
    }

    updateWalls(f) {
      const dist = f.dist;
      const k0 = Math.floor(dist / WALL_STEP);
      this.walls.position.z = -(dist - k0 * WALL_STEP);
      if (k0 === this.wallK) return;
      this.wallK = k0;
      const gy = this.gy;
      const pos = this.walls.geometry.attributes.position.array, col = this.walls.geometry.attributes.color.array;
      const bands = this.wallBands;
      let o = 0;
      for (let si = 0; si < 2; si++) {
        const side = si ? 1 : -1;
        for (let j = 0; j <= WALL_SEGS; j++) {
          const k = k0 + j - WALL_BACK;
          const w = f.wallAt(side, k * WALL_STEP);
          const h = w.top - gy;
          const z = (j - WALL_BACK) * WALL_STEP;
          const H = (n) => hash(k, si, n);
          // [how far back from the wall line, height as a share of the wall]
          const l1 = 0.5 + H(1) * 1.3, l2 = l1 + 1.2 + H(2) * 1.8, l3 = l2 + 0.6 + H(3) * 1.4, l4 = l3 + 1.4 + H(4) * 2.2, l5 = l4 + 0.5 + H(5) * 1.6;
          const a = 0.3 + H(6) * 0.1, b = 0.64 + H(7) * 0.1;
          const prof = [
            [-0.6 - H(8) * 1.4, 0], [0, 0.07 + H(9) * 0.05], [l1, a], [l2, a + 0.035], [l3, b], [l4, b + 0.035], [l5, 1],
            [l5 + 26 + H(10) * 10, 1 + 0.05 + H(11) * 0.1], [190, 1.25 + H(12) * 0.3],
          ];
          for (let i = 0; i < WALL_PTS; i++) {
            pos[o] = w.x + side * prof[i][0];
            pos[o + 1] = gy + h * prof[i][1];
            pos[o + 2] = z;
            const c = bands[i], jt = 0.86 + hash(k, si * 16 + i, 40) * 0.28;
            col[o] = c[0] * jt; col[o + 1] = c[1] * jt; col[o + 2] = c[2] * jt;
            o += 3;
          }
        }
      }
      this.walls.geometry.attributes.position.needsUpdate = true;
      this.walls.geometry.attributes.color.needsUpdate = true;
    }

    // ----- Per-frame sync of game objects -----
    makeModel(M, keepGeo) {
      const ge = modelGeo(M, keepGeo);
      const grp = new T.Group();
      grp.rotation.order = 'YXZ';
      let lit = null;
      if (ge.lit) {
        lit = new T.Mesh(ge.lit, this.matLit);
        lit.castShadow = true;
        lit.receiveShadow = true;
        grp.add(lit);
      }
      if (ge.em) grp.add(new T.Mesh(ge.em, this.matEm));
      this.root.add(grp);
      return { grp, lit, model: M, ge, kind: 'model' };
    }
    drop(o) {
      this.root.remove(o.grp);
      if (o.ge && !o.ge.keep) {
        if (o.ge.lit) o.ge.lit.dispose();
        if (o.ge.em) o.ge.em.dispose();
        geoCache.delete(o.model);
      }
    }
    place(o, x, y, z, rx, ry, rz, sc, flash) {
      const g = o.grp;
      g.position.set(x, y, z);
      g.rotation.set(rx, ry, rz);
      g.scale.setScalar(sc);
      g.visible = true;
      if (o.lit) o.lit.material = flash > 0.6 ? this.matFlash : flash > 0 ? this.matFlashLo : this.matLit;
    }

    syncEnts(f) {
      const K = this.K, B = this.batch, fr = this.frame;
      for (const e of f.ents) {
        if (e.type === 'laser' || (e.type === 'hazard' && (e.kind === 'geyser' || e.kind === 'strike'))) continue;
        if (e.kind === 'missile') {
          if (e.z > 1) {
            B.quad(e.x, e.y, e.z, 1.4, 1.4, lin('#ff5af0'), 1, SHAPE.GLOW);
            this.alpha.push([e.z, e.x, e.y, 0.3, 0.3, lin('#2a1f30'), 1, SHAPE.SOLID, 0]);
          }
          continue;
        }
        let o = this.objs.get(e);
        if (e.type === 'ring') {
          if (!o) {
            const grp = new T.Mesh(this.ringGeo, this.ringMat.blue);
            this.root.add(grp);
            this.objs.set(e, (o = { grp, kind: 'ring' }));
          }
          o.seen = fr;
          o.grp.visible = e.z >= K.PZ - 0.5;
          o.grp.position.set(e.x, e.y, e.z);
          o.grp.scale.setScalar(e.rad);
          o.grp.material = e.passed ? this.ringMat.dim : e.bonus ? this.ringMat.gold : this.ringMat.blue;
          if (o.grp.visible && !e.passed) B.quad(e.x, e.y, e.z, e.rad * 1.25, e.rad * 1.25, lin(e.bonus ? '#ffd37a' : '#5fd4ff'), 0.55, SHAPE.RING, 0.2);
          continue;
        }
        if (e.type === 'pickup') {
          const P = this.pickup[e.kind] || this.pickup.scrap;
          if (!o) {
            const grp = new T.Mesh(P.geo, P.mat);
            this.root.add(grp);
            this.objs.set(e, (o = { grp, kind: 'pickup' }));
          }
          o.seen = fr;
          o.grp.position.set(e.x, e.y, e.z);
          o.grp.scale.setScalar(P.s);
          o.grp.rotation.set(f.t * 1.3, f.t * 2, f.t * 0.7);
          B.quad(e.x, e.y, e.z, P.s * 2.2, P.s * 2.2, lin(P.col), 0.7, SHAPE.GLOW);
          continue;
        }
        if (!e.model) continue;
        if (!o || o.model !== e.model) {
          if (o) this.drop(o);
          o = this.makeModel(e.model);
          this.objs.set(e, o);
        }
        o.seen = fr;
        this.place(o, e.x, e.y, e.z, e.rx, e.ry, e.rz, e.sc, e.flash > 0 ? 0.75 : 0);
      }
      for (const [e, o] of this.objs) {
        if (o.seen !== fr) {
          this.drop(o);
          this.objs.delete(e);
        }
      }
    }

    syncShip(f) {
      const K = this.K, B = this.batch, p = f.p;
      if (!this.ship || this.ship.model !== f.shipModel) {
        if (this.ship) this.drop(this.ship);
        this.ship = this.makeModel(f.shipModel, true);
      }
      const blink = f.v.invuln > 0 && p.dodgeT <= 0 && f.wb <= 0 && Math.floor(f.t * 20) % 2 === 0;
      const show = f.phase !== 'dead' && p.z > 0.6;
      this.ship.grp.visible = show && !blink;
      if (!show) return;
      const gold = f.wb > 0;
      // Wingtip vapour trails.
      const tc = lin(gold ? '#ffd37a' : '#e8f4ff');
      for (const tr of f.trails) {
        for (let i = 1; i < tr.length; i++) {
          const a = tr[i - 1], b = tr[i];
          if (b.a > 0.02) this.streak(a.x, a.y, a.z, b.x, b.y, b.z, Math.min(0.09, (3.5 * b.z) / this.V.F), tc, b.a * (1 - b.age / 0.4) * 0.3, 1.2);
        }
      }
      if (blink) return;
      this.place(this.ship, p.x, p.y, p.z, -p.pitch, p.vx * 0.015, p.roll + p.spin, K.SHIP_SC, f.v.flash > 0.2 ? 0.5 : 0);
      if (gold) B.quad(p.x, p.y, p.z, 2.6 * (0.9 + Math.sin(f.t * 20) * 0.1), 2.6, lin('#ffb347'), 0.22, SHAPE.GLOW);
      const eg = (gold ? 0.62 : 0.44) * (0.9 + Math.random() * 0.2);
      B.quad(p.x, p.y, p.z - 0.9, eg, eg, lin(gold ? '#ffd37a' : '#ffb347'), 0.8, SHAPE.GLOW);
      if (f.muzzle > 0) {
        const col = lin(gold ? '#ffd37a' : K.WEAPON_COL[f.st.primary.arch] || '#7fe4ff');
        const k = f.muzzle / 0.06;
        for (const gx of gold ? [f.muzzleX, 2.3, -2.3] : [f.muzzleX]) {
          const w = f.shipPoint(gx, -0.15, 2.9);
          const r = 0.5 * (0.7 + k * 0.5);
          B.quad(w[0], w[1], w[2], r, r, col, 0.8 * k, SHAPE.GLOW);
        }
      }
    }

    // A line of light from a to b. `minPx` keeps far-off shots at least that many pixels wide.
    streak(ax, ay, az, bx, by, bz, width, col, alpha, minPx) {
      if (az < 0.8 || bz < 0.8) return;
      const V = this.V;
      const sa = V.F / az, sb = V.F / bz;
      let dx = (bx - V.camX) * sb - (ax - V.camX) * sa, dy = (by - V.camY) * sb - (ay - V.camY) * sa;
      const l = Math.hypot(dx, dy);
      if (l < 0.001) {
        dx = 1;
        dy = 0;
      } else {
        dx /= l;
        dy /= l;
      }
      const wa = Math.max(width, (minPx || 0) / sa) * 0.5, wb = Math.max(width, (minPx || 0) / sb) * 0.5;
      const nx = -dy, ny = dx;
      this.batch.put(ax - nx * wa, ay - ny * wa, az, -1, 0, ax + nx * wa, ay + ny * wa, az, 1, 0, bx + nx * wb, by + ny * wb, bz, 1, 1, bx - nx * wb, by - ny * wb, bz, -1, 1, col, alpha, SHAPE.STREAK, 0);
    }

    syncShots(f) {
      const B = this.batch, V = this.V;
      for (const b of f.bolts) {
        if (b.z < 0.9) continue;
        const px = b.z / V.F;
        if (b.kind === 'nova') B.quad(b.x, b.y, b.z, 2.5, 2.5, lin('#d6e6ff'), 1, SHAPE.GLOW);
        else if (b.kind === 'missile' || b.kind === 'flak') B.quad(b.x, b.y, b.z, 1.2, 1.2, lin(b.col), 1, SHAPE.GLOW);
        else {
          const c = lin(b.col);
          const len = b.rail ? 7 : 3.2;
          this.streak(b.x - (b.vx / b.vz) * len, b.y - (b.vy / b.vz) * len, b.z - len, b.x, b.y, b.z, b.r * 1.5, c, 1, 2.5);
          const r = Math.max(3 * px, b.r * 2);
          B.quad(b.x, b.y, b.z, r, r, c, 0.8, SHAPE.GLOW);
        }
      }
      for (const b of f.eb) {
        if (b.z < 0.9) continue;
        const px = b.z / V.F;
        const c = lin(b.col);
        this.streak(b.x - b.vx * 0.06, b.y - b.vy * 0.06, b.z - b.vz * 0.06, b.x, b.y, b.z, b.r * 1.3, c, 0.6, 2);
        const r = Math.max(4 * px, b.r * 2.4);
        B.quad(b.x, b.y, b.z, r, r, c, 1, SHAPE.GLOW);
        // A solid bright core, so enemy shots stay easy to read against the bloom.
        const rc = Math.max(1.5 * px, b.r * 0.45);
        this.alpha.push([b.z, b.x, b.y, rc, rc, [1.6, 1.6, 1.6], 1, SHAPE.DISC, 0]);
      }
      for (const a of f.arcs) {
        // Chain lightning between two points: a jagged run of short streaks.
        const c = lin('#bfe8ff');
        let px = a.a[0], py = a.a[1], pz = a.a[2];
        for (let i = 1; i <= 6; i++) {
          const t = i / 6, j = i < 6 ? 0.5 : 0;
          const x = U.lerp(a.a[0], a.b[0], t) + U.rand(-j, j), y = U.lerp(a.a[1], a.b[1], t) + U.rand(-j, j), z = U.lerp(a.a[2], a.b[2], t);
          this.streak(px, py, pz, x, y, z, 0.25, c, 1, 2);
          px = x; py = y; pz = z;
        }
      }
    }

    syncParts(f) {
      const B = this.batch, V = this.V;
      let li = 0;
      for (const q of f.parts) {
        if (q.z < 0.9) continue;
        const k = q.life / q.max;
        const px = q.z / V.F;
        if (q.ring) {
          const rad = q.size * (0.15 + 0.85 * Math.sqrt(1 - k));
          const t = U.clamp(Math.max(1.5 * px, 0.45 * k) / rad, 0.012, 0.6);
          B.quad(q.x, q.y, q.z, rad / (1 - t), (rad * 0.62) / (1 - t), lin(q.col), k * 0.9, SHAPE.RING, t);
        } else if (q.smoke) {
          const r = q.size * (0.5 + (1 - k) * 0.9);
          this.alpha.push([q.z, q.x, q.y, r, r, lin(q.col), Math.min(1, k * 1.6) * 0.42, SHAPE.SMOKE, 0]);
        } else if (q.shard) {
          this.alpha.push([q.z, q.x, q.y, Math.max(1.5 * px, q.size), q.rot, lin(q.col), Math.min(1, k * 2), -1, 0]);
        } else if (q.glow) {
          const r = q.size * (0.5 + k * 0.6);
          B.quad(q.x, q.y, q.z, r, r, lin(q.col), Math.min(1, k * 1.6), SHAPE.GLOW);
          // The white flash at the heart of a blast lights the scenery around it.
          if (q.max === 0.25 && q.size >= 3 && li < this.lights.length - 1) {
            const L = this.lights[li++];
            L.position.set(q.x, q.y, q.z);
            L.color.setRGB(1, 0.78, 0.5);
            L.intensity = 55 * q.size * q.size * k;
          }
        } else {
          const s = Math.max(px, q.size) * 0.5;
          this.alpha.push([q.z, q.x, q.y, s, s, lin(q.col), 1, SHAPE.SOLID, 0]);
        }
      }
      for (let i = li; i < this.lights.length - 1; i++) this.lights[i].intensity = 0;
      // The last light belongs to the ship's guns.
      const M = this.lights[this.lights.length - 1];
      if (f.muzzle > 0 && f.phase !== 'dead') {
        const c = lin(f.wb > 0 ? '#ffd37a' : this.K.WEAPON_COL[f.st.primary.arch] || '#7fe4ff');
        M.position.set(f.p.x, f.p.y, f.p.z + 2.5);
        M.color.setRGB(c[0], c[1], c[2]);
        M.intensity = 260 * (f.muzzle / 0.06);
      } else M.intensity = 0;
    }

    flushAlpha() {
      const B = this.batchA, A = this.alpha;
      A.sort((a, b) => b[0] - a[0]);
      for (const it of A) {
        const z = it[0], x = it[1], y = it[2];
        if (it[7] === -1) {
          // Tumbling shard: a triangle spun by `rot`.
          const s = it[3], c = Math.cos(it[4]), sn = Math.sin(it[4]);
          const P = (lx, ly) => [x + lx * c - ly * sn, y + lx * sn + ly * c];
          const a = P(-s, 0.4 * s), b = P(s, 0.2 * s), d = P(-0.2 * s, -0.7 * s);
          B.put(a[0], a[1], z, 0, 0, b[0], b[1], z, 0, 0, d[0], d[1], z, 0, 0, d[0], d[1], z, 0, 0, it[5], it[6], SHAPE.SOLID, 0);
        } else B.quad(x, y, z, it[3], it[4], it[5], it[6], it[7], it[8]);
      }
      A.length = 0;
    }

    setCamera(f) {
      const V = f.view, cam = this.cam, W = G.W, H = G.H;
      const n = 0.5, fz = 2000;
      cam.position.set(V.camX, V.camY, 0);
      // The game's own projection (focal length F, vanishing point a little above centre)...
      const P = this.m1.set(
        (2 * V.F) / W, 0, -(V.cx - W / 2) / (W / 2), 0,
        0, (2 * V.F) / H, -(H / 2 - V.cy) / (H / 2), 0,
        0, 0, -(fz + n) / (fz - n), (-2 * fz * n) / (fz - n),
        0, 0, -1, 0);
      // ...then the screen roll and shake, exactly as the 2D canvas applies them.
      const c = Math.cos(f.camRoll), s = Math.sin(f.camRoll);
      const tx = ((G.shakeX || 0) * 2) / W, ty = (-(G.shakeY || 0) * 2) / H;
      const Rm = this.m2.set(
        c, (H / W) * s, 0, tx,
        -(W / H) * s, c, 0, ty,
        0, 0, 1, 0,
        0, 0, 0, 1);
      cam.projectionMatrix.multiplyMatrices(Rm, P);
      cam.projectionMatrixInverse.copy(cam.projectionMatrix).invert();
    }

    render(f) {
      const w = G.canvas.width, h = G.canvas.height;
      if (w !== this.w || h !== this.h) {
        this.w = w;
        this.h = h;
        this.r.setSize(w, h, false);
        this.post.resize(w, h);
      }
      this.frame++;
      this.V = f.view;
      this.setTheme(f.th);
      this.setCamera(f);
      if (this.ground) this.updateGround(f.dist);
      if (this.walls) this.updateWalls(f);
      this.batch.begin();
      this.batchA.begin();
      this.alpha.length = 0;
      this.syncEnts(f);
      this.syncShip(f);
      this.syncShots(f);
      this.syncParts(f);
      this.flushAlpha();
      this.batch.end();
      this.batchA.end();

      const wb = f.wb > 0 ? Math.min(1, f.wb * 2) : 0;
      this.r.setRenderTarget(this.post.sceneRT);
      this.r.render(this.scene, this.cam);
      this.post.run(0.8 + wb * 0.25 + f.speedFx * 0.1, [1.12, 1.0, 0.8], wb * 0.35);
    }

    show(on) {
      if (this.shown === on) return;
      this.shown = on;
      this.canvas.style.display = on ? 'block' : 'none';
    }
  }

  // ---------- Public surface ----------
  GL.supported = () => !!T && !GL.failed;
  // The URL wins (?gl=0 or ?gl=1), then the saved setting, which defaults to on.
  GL.wanted = function (th) {
    if (!th || !th.gl || !GL.supported()) return false;
    const q = new URLSearchParams(location.search).get('gl');
    if (q === '0') return false;
    if (q === '1') return true;
    return G.save.data.settings.gl !== false;
  };
  GL.get = function () {
    if (GL.r || GL.failed) return GL.r;
    try {
      GL.r = new Renderer();
    } catch (e) {
      GL.failed = true;
      console.warn('3D renderer unavailable, using the 2D one:', e && e.message);
    }
    return GL.r;
  };
  GL.show = (on) => {
    if (GL.r) GL.r.show(on);
  };

  // G swaps renderers in the middle of a flight, to compare them.
  window.addEventListener('keydown', (e) => {
    if (e.code !== 'KeyG' || e.repeat || !G.mode || !G.mode.th || !G.mode.th.gl || !GL.supported()) return;
    const st = G.save.data.settings;
    st.gl = !G.mode.gl;
    G.save.write();
    G.mode.gl = st.gl ? GL.get() : null;
    G.popups.add(G.W / 2, 90, G.mode.gl ? '3D RENDERER' : 'CLASSIC RENDERER', '#aab6d6', 14, 1);
  });
})();

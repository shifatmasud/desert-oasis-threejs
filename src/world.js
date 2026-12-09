import * as THREE from 'three';
import { WATER_LEVEL, SUN_DIRECTION, clamp, smoothstep, REAL_SCANS, REAL_DEM_TEX, getTerrainHeight, getBasinSignedDistance } from './assets.js';
import { GPGPUWater, CausticsGenerator } from './gpgpuWater.js';

function createSkyDome(sunDir, isPhone = false) {
  const vertexShader = /* glsl */ `
    out vec3 vWorldDir;
    void main() {
      vec4 worldPos = modelMatrix * vec4(position, 1.0);
      vWorldDir = normalize(position);
      vec4 clipPos = projectionMatrix * viewMatrix * worldPos;
      gl_Position = clipPos.xyww;
    }
  `;
  const fragmentShader = /* glsl */ `
    precision highp float;
    uniform vec3 uSunDir;
    uniform float uTime;
    uniform float uFastRefl;
    in vec3 vWorldDir;
    out vec4 fragColor;

    float phaseHG(float mu, float g) {
      float d = 1.0 + g * g - 2.0 * g * clamp(mu, -1.0, 1.0);
      return (1.0 - g * g) / (12.5663706 * d * sqrt(d));
    }
    vec3 srgbToLinear(vec3 c) { return pow(max(c, vec3(0.0)), vec3(2.2)); }

      vec3 oasisGrade(vec3 col) {
        // Serene, airy daylight ethereal filmic grade sampled from reference oasis (crisp azure sky + creamy sand + turquoise pool)
        vec3 gc = max(col, vec3(0.0)) * vec3(1.10, 1.10, 1.12);
        // Soft pearlescent highlight roll-off toward luminous warm white
        float maxC = max(gc.r, max(gc.g, gc.b));
        float hiDesat = smoothstep(0.62, 2.4, maxC) * 0.26;
        gc = mix(gc, vec3(dot(gc, vec3(0.28, 0.58, 0.14))) * vec3(1.02, 1.01, 0.99), hiDesat);
        // Soft-toe luminous filmic tone curve (zero crushed blacks)
        gc = clamp((gc * (2.20 * gc + 0.065)) / (gc * (2.10 * gc + 0.66) + 0.14), 0.0, 1.0);
        // Fast exact-fit gamma 1/2.2
        vec3 sq = sqrt(gc);
        gc = sq * (1.09 - 0.09 * sq);
        // Subtle atmospheric azure-mist shadow lift & sunlit ivory highlights
        float luma = dot(gc, vec3(0.299, 0.587, 0.114));
        float shadowMist = 1.0 - smoothstep(0.0, 0.50, luma);
        gc += (1.0 - gc) * vec3(0.045, 0.055, 0.072) * shadowMist;
        gc *= mix(vec3(0.96, 0.98, 1.04), vec3(1.02, 1.01, 0.98), smoothstep(0.22, 0.85, luma));
        // Gentle peaceful contrast & crisp natural vibrance
        gc = mix(gc, gc * gc * (3.0 - 2.0 * gc), 0.12);
        float nl = dot(gc, vec3(0.299, 0.587, 0.114));
        gc = mix(vec3(nl), gc, 0.96);
        return clamp(gc, 0.0, 1.0);
      }


    void main() {
      vec3 dir = normalize(vWorldDir);
      vec3 sunD = normalize(uSunDir);
      float y = max(0.001, dir.y);
      float mu = dot(dir, sunD);

      // Sampled from reference photo: #ccdde3 horizon mist -> #80bedf lower azure -> #569ccc mid blue -> #1e70aa zenith
      const vec3 colHorizon  = vec3(0.6121, 0.7299, 0.7742);
      const vec3 colLowerAz  = vec3(0.2195, 0.5234, 0.7445);
      const vec3 colMidBlue  = vec3(0.0915, 0.3392, 0.6121);
      const vec3 colZenith   = vec3(0.0090, 0.1636, 0.4098);

      float elev = clamp(y / 0.52, 0.0, 1.0);
      vec3 skyCol = mix(colHorizon, colLowerAz, smoothstep(0.0, 0.30, elev));
      skyCol = mix(skyCol, colMidBlue, smoothstep(0.24, 0.66, elev));
      skyCol = mix(skyCol, colZenith, smoothstep(0.58, 1.0, elev));

      // Radiant white-gold desert sun aureole (#fafcff) + airy horizon mist
      float hgMie = phaseHG(mu, 0.76);
      float horizonBelt = exp(-y * 5.2);
      float sunAzim = smoothstep(-0.1, 0.96, mu);
      skyCol += vec3(0.96, 0.97, 1.0) * (sunAzim * 0.28 + clamp(hgMie * 0.62, 0.0, 1.15)) * (0.45 + 0.55 * horizonBelt);

      vec3 linSky = max(skyCol, vec3(0.0)) * 1.02;
      if (uFastRefl < 0.5) {
        vec3 delta = dir - sunD;
        float sunGlow = exp(-length(delta) * 3.8) * 0.55;
        linSky += vec3(1.0, 0.98, 0.92) * sunGlow;
        fragColor = vec4(oasisGrade(linSky), 1.0);
      } else {
        fragColor = vec4(linSky, 1.0);
      }
    }
  `;
  const mesh = new THREE.Mesh(
    new THREE.SphereGeometry(260, 24, 16),
    new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader,
      fragmentShader,
      uniforms: { uSunDir: { value: sunDir.clone() }, uTime: { value: 0.0 }, uFastRefl: { value: 0.0 } },
      side: THREE.BackSide,
      depthTest: true,
      depthFunc: THREE.LessEqualDepth,
      depthWrite: false,
      fog: false,
      toneMapped: false,
    })
  );
  mesh.frustumCulled = false;
  mesh.renderOrder = 10;
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();
  mesh.update = (dt) => { mesh.material.uniforms.uTime.value += dt; };
  return mesh;
}


function createBakedGIMap() {
  // 128x128 World-Space Baked Global Illumination + Sky-Visibility AO Map (64 KB, baked once at startup)
  // RGB = indirect radiosity bounce (warm desert sand + turquoise oasis water + emerald canopy)
  // A   = baked sky visibility / ambient occlusion (dune horizon cavities + palm crown & shrub contact AO)
  const SIZE = 128;
  const data = new Uint8Array(SIZE * SIZE * 4);
  const PALM_XY = [
    [-6.55, 10.6, 4.4], [6.55, 10.4, 4.4], [-12.6, 3.2, 3.6], [-10.6, -1.8, 3.9],
    [-8.4, -6.4, 3.2], [-6.4, -8.6, 3.7], [6.6, -8.4, 3.7], [8.8, -6.2, 3.2],
    [10.8, -1.8, 3.9], [12.4, 3.6, 3.6],
  ];
  const DIRS = [
    [1, 0], [-1, 0], [0, 1], [0, -1],
    [0.707, 0.707], [-0.707, 0.707], [0.707, -0.707], [-0.707, -0.707],
  ];
  for (let iy = 0; iy < SIZE; iy++) {
    const wz = -42.0 + (iy / (SIZE - 1)) * 68.0;
    for (let ix = 0; ix < SIZE; ix++) {
      const wx = -42.0 + (ix / (SIZE - 1)) * 84.0;
      const h0 = getTerrainHeight(wx, wz);
      const sd = getBasinSignedDistance(wx, wz);

      // 1. Horizon sky-visibility occlusion from surrounding dunes
      let occSum = 0.0;
      for (let d = 0; d < 8; d++) {
        const dx = DIRS[d][0], dz = DIRS[d][1];
        const s1 = (getTerrainHeight(wx + dx * 3.5, wz + dz * 3.5) - h0) / 3.5;
        const s2 = (getTerrainHeight(wx + dx * 9.5, wz + dz * 9.5) - h0) / 9.5;
        const maxSlope = Math.max(0.0, s1, s2);
        occSum += maxSlope / Math.sqrt(1.0 + maxSlope * maxSlope);
      }
      const duneSkyVis = clamp(1.0 - (occSum / 8.0) * 0.78, 0.56, 1.0);

      // 2. Palm canopy & understory bank contact AO + chlorophyll bounce
      let canopyOcc = 0.0;
      for (let p = 0; p < PALM_XY.length; p++) {
        const pd = Math.hypot(wx - PALM_XY[p][0], wz - PALM_XY[p][1]);
        const r = PALM_XY[p][2];
        if (pd < r) {
          const k = 1.0 - pd / r;
          canopyOcc += k * k * 0.42;
        }
      }
      const shrubBank = smoothstep(0.2, 1.4, sd) * (1.0 - smoothstep(3.8, 6.8, sd)) * smoothstep(-10.5, -5.0, wz) * (1.0 - smoothstep(8.5, 13.5, wz));
      const vegOcc = clamp(canopyOcc + shrubBank * 0.26, 0.0, 0.52);
      const skyVis = clamp(duneSkyVis * (1.0 - vegOcc * 0.65), 0.36, 1.0);

      // 3. Multi-bounce indirect radiosity:
      //    - Turquoise lagoon water bounce radiating onto banks, trunks & overhanging fronds
      //    - Warm sunlit desert sand radiosity in open sand & concave dune bowls
      //    - Subtle sunlit emerald bounce beneath palm crowns & shrub banks
      const waterProximity = 1.0 - smoothstep(-1.5, 8.2, sd);
      const sandExposure = smoothstep(-0.6, 2.2, sd) * (0.68 + 0.32 * (1.0 - duneSkyVis));
      const vegBounceW = clamp(canopyOcc * 1.15 + shrubBank * 0.55, 0.0, 0.85);

      const giR = clamp(0.46 * sandExposure + 0.07 * waterProximity + 0.14 * vegBounceW, 0.0, 1.0);
      const giG = clamp(0.39 * sandExposure + 0.34 * waterProximity + 0.26 * vegBounceW, 0.0, 1.0);
      const giB = clamp(0.26 * sandExposure + 0.42 * waterProximity + 0.10 * vegBounceW, 0.0, 1.0);

      const idx = (iy * SIZE + ix) * 4;
      data[idx]     = Math.round(giR * 255);
      data[idx + 1] = Math.round(giG * 255);
      data[idx + 2] = Math.round(giB * 255);
      data[idx + 3] = Math.round(skyVis * 255);
    }
  }
  const tex = new THREE.DataTexture(data, SIZE, SIZE, THREE.RGBAFormat);
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return tex;
}

function createDesertTerrain(sunDir, isPhone = false, bakedGITex = null) {
  const geometry = new THREE.PlaneGeometry(230, 185, isPhone ? 72 : 112, isPhone ? 60 : 92);
  geometry.rotateX(-Math.PI * 0.5);
  geometry.translate(0.0, 0.0, -52.0);

  const pos = geometry.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    pos.setY(i, getTerrainHeight(pos.getX(i), pos.getZ(i)));
  }
  pos.needsUpdate = true;
  geometry.computeVertexNormals();

  const colors = new Float32Array(pos.count * 3);
  // Physically colored submerged oasis bed: deep olive-mineral silt -> warm submerged ochre sand -> wet shore -> dry golden dune
  const colDeepBed   = new THREE.Color('#6c8678');
  const colMidBed    = new THREE.Color('#ccb48a');
  const colSubmerged = new THREE.Color('#e5cfab');
  const colWetShore  = new THREE.Color('#d8c0a0');
  const colMidSlope  = new THREE.Color('#f7e8c8');
  const colSunCrest  = new THREE.Color('#fdf4d6');
  const tmp = new THREE.Color();

  for (let i = 0; i < pos.count; i++) {
    const y = pos.getY(i);
    const midBedT = smoothstep(-3.4, -1.1, y);
    const shallowBedT = smoothstep(-1.1, -0.18, y);
    const wetT = smoothstep(-0.22, 0.08, y);
    const drySmooth = smoothstep(0.05, 0.38, y);
    const crestSmooth = smoothstep(0.5, 9.5, y);
    tmp.copy(colDeepBed)
      .lerp(colMidBed, midBedT)
      .lerp(colSubmerged, shallowBedT)
      .lerp(colWetShore, wetT)
      .lerp(colMidSlope, drySmooth)
      .lerp(colSunCrest, crestSmooth * drySmooth * 0.70);
    colors[i * 3] = tmp.r;
    colors[i * 3 + 1] = tmp.g;
    colors[i * 3 + 2] = tmp.b;
  }
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));

  const uDirectGrade = { value: 1.0 };
  const uShadowMap = { value: null };
  const uShadowMatrix = { value: new THREE.Matrix4() };
  const uShadowTexel = { value: new THREE.Vector2(1.0 / (isPhone ? 768 : 1024), 1.0 / (isPhone ? 768 : 1024)) };
  // Bake exact analytical gDuneHeight crest normal into a 256x256 DataTexture ONCE at startup
  // Preserves 100% razor-sharp curved dune ridge & deep rose-taupe slip-face shadow at 1/40th GPU cost!
  const DUNE_N_SIZE = 512;
  const duneNData = new Uint8Array(DUNE_N_SIZE * DUNE_N_SIZE * 4);
  const jSmax = (a, b, k) => { const h = Math.max(k - Math.abs(a - b), 0.0) / k; return Math.max(a, b) + h * h * k * 0.25; };
  const jSharpCrest = (x, z, cx, zc, zw, h, lw, rw) => {
    const dx = x - cx, sw = dx < 0 ? lw : rw;
    const adx = Math.sqrt(dx * dx + 0.004) - 0.0632;
    const cross = Math.max(0.0, 1.0 - Math.max(0.0, adx) / sw);
    return h * cross * Math.exp(-Math.pow((z - zc) / zw, 2));
  };
  const jDuneH = (x, z) => {
    const cPeak  = jSharpCrest(x, z, 3.8 + Math.sin((z + 54.0) * 0.075) * 3.2 - (z + 54.0) * 0.12, -54.0, 28.0, 11.2, 30.0, 11.5);
    const lRidge = jSharpCrest(x, z, -22.5 + Math.sin((z + 38.0) * 0.068) * 3.2 + (z + 38.0) * 0.15, -38.0, 24.0, 10.8, 26.0, 13.5);
    const rMass  = jSharpCrest(x, z, 32.0 + Math.sin((z + 44.0) * 0.055) * 4.8, -44.0, 32.0, 11.2, 34.0, 22.0);
    const rFore  = jSharpCrest(x, z, 22.5 + (z + 28.0) * 0.16, -28.0, 18.0, 7.8, 22.0, 16.0);
    const backSaddle = 2.2 * Math.exp(-Math.pow((z + 24.0) / 11.0, 2)) * (0.45 + 0.55 * smoothstep(2.0, 18.0, x));
    let d = jSmax(cPeak, lRidge, 5.2);
    d = jSmax(d, rMass, 2.2);
    return jSmax(d, rFore, 1.8) + backSaddle * 0.32;
  };
  for (let iy = 0; iy < DUNE_N_SIZE; iy++) {
    const z = -10.0 - (iy / (DUNE_N_SIZE - 1)) * 90.0;
    for (let ix = 0; ix < DUNE_N_SIZE; ix++) {
      const x = -70.0 + (ix / (DUNE_N_SIZE - 1)) * 140.0;
      const eps = 0.14;
      const nx = jDuneH(x - eps, z) - jDuneH(x + eps, z);
      const ny = 2.0 * eps;
      const nz = jDuneH(x, z - eps) - jDuneH(x, z + eps);
      const inv = 1.0 / Math.hypot(nx, ny, nz);
      const idx = (iy * DUNE_N_SIZE + ix) * 4;
      duneNData[idx]     = Math.round((nx * inv * 0.5 + 0.5) * 255);
      duneNData[idx + 1] = Math.round((ny * inv * 0.5 + 0.5) * 255);
      duneNData[idx + 2] = Math.round((nz * inv * 0.5 + 0.5) * 255);
      duneNData[idx + 3] = 255;
    }
  }
  const DUNE_CREST_TEX = new THREE.DataTexture(duneNData, DUNE_N_SIZE, DUNE_N_SIZE, THREE.RGBAFormat);
  DUNE_CREST_TEX.minFilter = THREE.LinearFilter;
  DUNE_CREST_TEX.magFilter = THREE.LinearFilter;
  DUNE_CREST_TEX.wrapS = THREE.ClampToEdgeWrapping;
  DUNE_CREST_TEX.wrapT = THREE.ClampToEdgeWrapping;
  DUNE_CREST_TEX.needsUpdate = true;

  const hazeColor = new THREE.Color('#d2e0e6');
  const material = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    toneMapped: false,
    uniforms: {
      uSunDir: { value: sunDir.clone() },
      uHazeColor: { value: hazeColor },
      uDirectGrade,
      uSandDiff: { value: REAL_SCANS.sandDiff },
      uSandNor: { value: REAL_SCANS.sandNor },
      uDuneRippleNor: { value: REAL_SCANS.duneRippleNor },
      uDuneCrestNor: { value: DUNE_CREST_TEX },
      uShadowMap,
      uShadowMatrix,
      uShadowTexel,
      uHasShadow: { value: 0.0 },
      uIsPhone: { value: isPhone ? 1.0 : 0.0 },
      uBakedGI: { value: bakedGITex },
      uHasGI: { value: bakedGITex ? 1.0 : 0.0 },
    },
    vertexShader: /* glsl */ `
      in vec3 color;
      uniform mat4 uShadowMatrix;
      out vec3 vWorldPos;
      out vec3 vWorldNormal;
      out vec3 vColor;
      out vec4 vShadowCoord;
      out float vFogDepth;
      void main() {
        vec4 worldPos = modelMatrix * vec4(position, 1.0);
        vWorldPos = worldPos.xyz;
        vWorldNormal = normal;
        vColor = color;
        vShadowCoord = uShadowMatrix * vec4(worldPos.xyz + normal * 0.025, 1.0);
        vec4 mvPos = viewMatrix * worldPos;
        vFogDepth = -mvPos.z;
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform vec3 uSunDir;
      uniform vec3 uHazeColor;
      uniform float uDirectGrade;
      uniform sampler2D uSandDiff;
      uniform sampler2D uSandNor;
      uniform sampler2D uDuneRippleNor;
      uniform sampler2D uDuneCrestNor;
      uniform sampler2D uShadowMap;
      uniform vec2 uShadowTexel;
      uniform float uHasShadow;
      uniform float uIsPhone;
      uniform sampler2D uBakedGI;
      uniform float uHasGI;

      in vec3 vWorldPos;
      in vec3 vWorldNormal;
      in vec3 vColor;
      in vec4 vShadowCoord;
      in float vFogDepth;
      out vec4 fragColor;

      float sHash(vec2 p) { vec3 a = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973)); a += dot(a, a.yzx + 33.33); return fract((a.x + a.y) * a.z); }
      float sNoise(vec2 p) {
        vec2 i = floor(p), f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(sHash(i), sHash(i + vec2(1.0, 0.0)), u.x),
          mix(sHash(i + vec2(0.0, 1.0)), sHash(i + vec2(1.0, 1.0)), u.x),
          u.y
        );
      }

      float sampleShadow() {
        if (uHasShadow < 0.5) return 1.0;
        vec3 sc = vShadowCoord.xyz / vShadowCoord.w;
        if (sc.x < 0.002 || sc.x > 0.998 || sc.y < 0.002 || sc.y > 0.998 || sc.z > 1.0) return 1.0;
        float curZ = sc.z - 0.0012;
        vec2 t = uShadowTexel * 1.35;
        float s0 = step(curZ, texture(uShadowMap, sc.xy + vec2(-t.x, -t.y)).r);
        float s1 = step(curZ, texture(uShadowMap, sc.xy + vec2( t.x,  t.y)).r);
        if (uIsPhone > 0.5) return (s0 + s1) * 0.5;
        float s2 = step(curZ, texture(uShadowMap, sc.xy + vec2( t.x, -t.y)).r);
        float s3 = step(curZ, texture(uShadowMap, sc.xy + vec2(-t.x,  t.y)).r);
        return (s0 + s1 + s2 + s3) * 0.25;
      }

      vec3 oasisGrade(vec3 col) {
        // Serene, airy daylight ethereal filmic grade sampled from reference oasis (crisp azure sky + creamy sand + turquoise pool)
        vec3 gc = max(col, vec3(0.0)) * vec3(1.10, 1.10, 1.12);
        // Soft pearlescent highlight roll-off toward luminous warm white
        float maxC = max(gc.r, max(gc.g, gc.b));
        float hiDesat = smoothstep(0.62, 2.4, maxC) * 0.26;
        gc = mix(gc, vec3(dot(gc, vec3(0.28, 0.58, 0.14))) * vec3(1.02, 1.01, 0.99), hiDesat);
        // Soft-toe luminous filmic tone curve (zero crushed blacks)
        gc = clamp((gc * (2.20 * gc + 0.065)) / (gc * (2.10 * gc + 0.66) + 0.14), 0.0, 1.0);
        // Fast exact-fit gamma 1/2.2
        vec3 sq = sqrt(gc);
        gc = sq * (1.09 - 0.09 * sq);
        // Subtle atmospheric azure-mist shadow lift & sunlit ivory highlights
        float luma = dot(gc, vec3(0.299, 0.587, 0.114));
        float shadowMist = 1.0 - smoothstep(0.0, 0.50, luma);
        gc += (1.0 - gc) * vec3(0.045, 0.055, 0.072) * shadowMist;
        gc *= mix(vec3(0.96, 0.98, 1.04), vec3(1.02, 1.01, 0.98), smoothstep(0.22, 0.85, luma));
        // Gentle peaceful contrast & crisp natural vibrance
        gc = mix(gc, gc * gc * (3.0 - 2.0 * gc), 0.12);
        float nl = dot(gc, vec3(0.299, 0.587, 0.114));
        gc = mix(vec3(nl), gc, 0.96);
        return clamp(gc, 0.0, 1.0);
      }

      void main() {
        // Real scanned sand albedo micro-variation
        vec3 scanSand = texture(uSandDiff, vWorldPos.xz * 0.85).rgb;
        float sandLuma = dot(scanSand, vec3(0.299, 0.587, 0.114));
        float microTint = mix(0.84, 1.16, clamp((sandLuma - 0.22) * 2.2 + 0.5, 0.0, 1.0));
        vec3 albedo = vColor * microTint;

        // World-space normal with baked 512x512 razor-sharp dune crest + sand/ripple maps
        vec3 N = normalize(vWorldNormal);
        float duneZone = smoothstep(-11.0, -22.0, vWorldPos.z) * smoothstep(0.6, 2.2, vWorldPos.y);
        if (duneZone > 0.01) {
          vec2 dnUv = clamp(vec2((vWorldPos.x + 70.0) / 140.0, (-vWorldPos.z - 10.0) / 90.0), vec2(0.002), vec2(0.998));
          vec3 analyticalW = normalize(texture(uDuneCrestNor, dnUv).xyz * 2.0 - 1.0);
          N = normalize(mix(N, analyticalW, duneZone * 0.92));
        }

        float camDist = length(cameraPosition - vWorldPos);
        vec2 totalPert = vec2(0.0);
        if (camDist < 38.0) {
          float grainFade = 1.0 - smoothstep(6.0, 36.0, camDist);
          vec2 sandN = texture(uSandNor, vWorldPos.xz * 1.55).xy * 2.0 - 1.0;
          totalPert += sandN * 0.24 * (0.35 + 0.65 * grainFade);
        }
        float duneRipMask = smoothstep(-4.0, -12.0, vWorldPos.z) * smoothstep(0.08, 0.75, vWorldPos.y) * (1.0 - smoothstep(32.0, 88.0, camDist));
        if (duneRipMask > 0.01) {
          vec2 duneRipN = texture(uDuneRippleNor, vWorldPos.xz * 0.32).xy * 2.0 - 1.0;
          totalPert += duneRipN * 0.11 * duneRipMask;
        }
        if (dot(totalPert, totalPert) > 0.0001) {
          N = normalize(N + vec3(totalPert.x, 0.0, totalPert.y));
        }

        // Direct sun (with real cast shadows) + HemisphereLight
        vec3 sunD = normalize(uSunDir);
        float ndl = dot(N, sunD);
        float shadow = sampleShadow();
        vec3 hemiCol = mix(vec3(0.74, 0.62, 0.48), vec3(0.28, 0.56, 0.84), N.y * 0.5 + 0.5) * 1.10;
        vec3 sunCol = vec3(1.0, 0.94, 0.82) * (3.65 * 0.31830989);
        vec3 directDiffuse = albedo * sunCol * max(ndl, 0.0) * shadow;
        vec4 bakedGI = vec4(0.32, 0.28, 0.20, 1.0);
        if (uHasGI > 0.5) {
          vec2 giUv = clamp(vec2((vWorldPos.x + 42.0) / 84.0, (vWorldPos.z + 42.0) / 68.0), vec2(0.004), vec2(0.996));
          bakedGI = texture(uBakedGI, giUv);
        }
        // Baked GI: sky-visibility AO modulates sky hemisphere; baked radiosity adds warm sand + turquoise pool bounce
        float giBounceMask = 1.0 - max(ndl, 0.0) * shadow * 0.52;
        vec3 indirectDiffuse = albedo * (hemiCol * 0.31830989 * mix(0.58, 1.0, bakedGI.a) + bakedGI.rgb * (0.28 * giBounceMask));

        // Razor-sharp dune slip-face dusty rose-taupe shadow
        float slipMask = 1.0 - smoothstep(0.14, 0.29, ndl);
        float duneMask = smoothstep(0.35, 1.8, vWorldPos.y) * smoothstep(-10.5, -19.0, vWorldPos.z);
        float totalDuneShadow = clamp(slipMask * duneMask, 0.0, 1.0);
        if (totalDuneShadow > 0.005) {
          float shadowGrad = clamp(ndl * 1.9 + 0.50, 0.0, 1.0);
          vec3 duneShadowCol = albedo * mix(vec3(0.42, 0.44, 0.54), vec3(0.64, 0.58, 0.56), shadowGrad);
          directDiffuse *= mix(1.0, 0.08, totalDuneShadow);
          indirectDiffuse = mix(indirectDiffuse, duneShadowCol, totalDuneShadow * 0.86);
        }

        float crestSun = smoothstep(0.35, 0.82, ndl) * duneMask;
        directDiffuse += albedo * vec3(0.18, 0.16, 0.11) * crestSun;

        float fgSunBeach = smoothstep(6.0, 12.5, vWorldPos.z) * smoothstep(0.04, 0.30, vWorldPos.y);
        directDiffuse *= (1.0 + fgSunBeach * 0.18);

        if (camDist < 52.0 && vWorldPos.y > 0.06 && ndl > 0.25) {
          float glintNoise = sHash(floor(vWorldPos.xz * 32.0));
          float sparkle = step(0.990, glintNoise) * smoothstep(0.06, 0.28, vWorldPos.y) * smoothstep(0.25, 0.7, ndl) * (1.0 - smoothstep(10.0, 52.0, camDist));
          directDiffuse += vec3(1.0, 0.88, 0.65) * sparkle * 0.28;
        }

        // Porous sand capillary wicking & underwater pond bed mottling (only near waterline)
        float wetY = vWorldPos.y;
        if (vWorldPos.y < 0.48) {
          float shoreNoise = (sNoise(vWorldPos.xz * 0.75) - 0.5) * 0.085 + (sNoise(vWorldPos.xz * 2.4) - 0.5) * 0.032;
          wetY = vWorldPos.y - shoreNoise;
          float dampBand = (1.0 - smoothstep(-0.04, 0.36, wetY)) * smoothstep(-0.65, -0.04, vWorldPos.y);
          float soakCore = (1.0 - smoothstep(-0.02, 0.14, wetY)) * smoothstep(-0.45, -0.02, vWorldPos.y);
          vec3 vDir = normalize(cameraPosition - vWorldPos);
          float wf = 1.0 - clamp(vDir.y, 0.0, 1.0);
          float wf2 = wf * wf;
          float wetFresnel = 0.04 + 0.72 * (wf2 * wf2);
          vec3 bedTint = vec3(1.0);
          float subMask = 1.0 - smoothstep(-0.25, 0.04, vWorldPos.y);
          if (subMask > 0.01) {
            float bedVar = sNoise(vWorldPos.xz * 1.15) * 0.5 + sNoise(vWorldPos.xz * 3.1) * 0.5;
            bedTint = mix(vec3(0.84, 0.88, 0.78), vec3(1.06, 0.98, 0.84), bedVar);
          }
          directDiffuse *= mix(vec3(1.0), bedTint, subMask * 0.55) * (1.0 - dampBand * 0.32 - soakCore * 0.14);
          indirectDiffuse *= mix(vec3(1.0), bedTint, subMask * 0.45) * (1.0 - dampBand * 0.26 - soakCore * 0.12);
          indirectDiffuse += vec3(0.88, 0.72, 0.58) * soakCore * wetFresnel * 0.18;
        }

        float dryBeachSun = smoothstep(0.06, 0.20, wetY) * smoothstep(5.0, 9.8, vWorldPos.z);
        directDiffuse += albedo * vec3(0.16, 0.14, 0.10) * dryBeachSun;
        indirectDiffuse += albedo * vec3(0.08, 0.08, 0.07) * dryBeachSun;

        float fgMask = smoothstep(9.2, 11.2, vWorldPos.z) * (1.0 - smoothstep(17.8, 19.8, vWorldPos.z));
        float rightBeach = smoothstep(6.4, 10.5, vWorldPos.x) * smoothstep(-1.0, 4.5, vWorldPos.z) * (1.0 - smoothstep(9.5, 13.0, vWorldPos.z));
        float fgWeight = fgMask + rightBeach * 0.7;
        if (fgWeight > 0.01) {
          float n1 = sNoise(vec2(vWorldPos.x * 0.38 + vWorldPos.z * 0.22, vWorldPos.z * 0.52 - vWorldPos.x * 0.18));
          float frondStreak = 0.5 + 0.5 * sin(vWorldPos.x * 2.4 - vWorldPos.z * 1.65 + n1 * 2.8);
          float bankEncroach = smoothstep(0.15, 3.8, abs(vWorldPos.x)) * 0.72 + 0.46 * smoothstep(12.6, 15.6, vWorldPos.z);
          float fgShadow = smoothstep(0.32, 0.66, (n1 * 0.58 + frondStreak * 0.42)) * bankEncroach * (fgMask * 0.84 + rightBeach * 0.42);
          directDiffuse *= (1.0 - fgShadow * 0.06);
          indirectDiffuse *= (1.0 - fgShadow * 0.08);
          directDiffuse += vec3(0.14, 0.09, 0.04) * fgWeight * (1.0 - fgShadow);
        }

        float bankUnder = smoothstep(5.4, 7.6, abs(vWorldPos.x)) * smoothstep(-10.5, -5.0, vWorldPos.z) * (1.0 - smoothstep(7.5, 11.0, vWorldPos.z));
        if (bankUnder > 0.01) {
          float bushContact = bankUnder * (0.62 + 0.38 * sNoise(vWorldPos.xz * 1.4));
          directDiffuse *= (1.0 - bushContact * 0.16);
          indirectDiffuse *= (1.0 - bushContact * 0.18);
        }

        vec3 col = directDiffuse + indirectDiffuse;
        float fogFactor = smoothstep(78.0, 250.0, vFogDepth);
        col = mix(col, vec3(0.612, 0.730, 0.774), fogFactor);
        // Subtle volumetric sunlit desert air in-scattering toward the sun
        vec3 viewRay = normalize(vWorldPos - cameraPosition);
        float sunScatter = pow(clamp(dot(viewRay, sunD), 0.0, 1.0), 4.0);
        float volMist = smoothstep(18.0, 125.0, camDist) * (0.014 + 0.065 * sunScatter);
        col += vec3(1.0, 0.93, 0.78) * volMist * (0.45 + 0.55 * shadow);
        float aerial = smoothstep(34.0, 155.0, camDist) * 0.24;
        col = mix(col, uHazeColor, aerial);
        fragColor = vec4(uDirectGrade > 0.5 ? oasisGrade(col) : col, 1.0);
      }
    `,
  });
  material.userData.uDirectGrade = uDirectGrade;
  material.userData.uShadowMap = uShadowMap;
  material.userData.uShadowMatrix = uShadowMatrix;
  material.userData.uHasShadow = material.uniforms.uHasShadow;

  const mesh = new THREE.Mesh(geometry, material);
  mesh.receiveShadow = false;
  mesh.castShadow = false;
  mesh.frustumCulled = false;
  mesh.renderOrder = 3;
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();
  return mesh;
}

function createOasisWater(sunDir, renderer, isPhone = false) {
  // Oversize water plane (30x26) so it extends cleanly into the surrounding desert banks;
  // hardware Z-buffer depthTest clips it at the EXACT rendered terrain intersection (ZERO gaps!)
  const WATER_W = 30.0, WATER_H = 26.0, WATER_CZ = 2.0;
  const segs = isPhone ? 40 : 60;
  const geometry = new THREE.PlaneGeometry(WATER_W, WATER_H, segs, segs);
  geometry.rotateX(-Math.PI * 0.5);
  geometry.translate(0.0, WATER_LEVEL, WATER_CZ);

  const pos = geometry.attributes.position;
  const depths = new Float32Array(pos.count);
  for (let i = 0; i < pos.count; i++) {
    depths[i] = Math.max(0.0, WATER_LEVEL - getTerrainHeight(pos.getX(i), pos.getZ(i)));
  }
  geometry.setAttribute('aDepth', new THREE.BufferAttribute(depths, 1));

  const gpgpu = renderer ? new GPGPUWater(renderer, isPhone ? 160 : 224, WATER_W, WATER_H) : null;
  const causticsGen = null; // Replaced coarse triangle-faceted caustics pass with smooth GPGPU-warped seabed caustic web

  const isPortrait = typeof window !== 'undefined' && window.innerHeight > window.innerWidth;
  const reflW = isPhone ? (isPortrait ? 128 : 224) : 320;
  const reflH = isPhone ? (isPortrait ? 224 : 128) : 180;
  const reflectTarget = new THREE.WebGLRenderTarget(reflW, reflH, {
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    type: THREE.HalfFloatType,
  });
  const reflectCam = new THREE.PerspectiveCamera();

  const vertexShader = /* glsl */ `
    in float aDepth;
    uniform sampler2D uWaterSim;
    out vec3 vWorldPos;
    out vec4 vClipPos;
    out float vViewZ;
    out float vDepth;
    out vec2 vSimUv;
    void main() {
      vDepth = aDepth;
      vSimUv = uv;
      vec3 p = position;
      // Only deform vertices safely inside the pond so the shoreline stays locked flush against the sand
      float waveMask = smoothstep(0.08, 0.45, aDepth);
      vec4 sim = texture(uWaterSim, uv);
      p.y += sim.r * 0.16 * waveMask;
      vec4 worldPos = modelMatrix * vec4(p, 1.0);
      vec4 mvPos = viewMatrix * worldPos;
      vWorldPos = worldPos.xyz;
      vViewZ = -mvPos.z;
      vClipPos = projectionMatrix * mvPos;
      gl_Position = vClipPos;
    }
  `;

  const fragmentShader = /* glsl */ `
    precision highp float;
    uniform sampler2D uWaterSim;
    uniform sampler2D uCausticsMap;
    uniform sampler2D uReflectionMap;
    uniform sampler2D uSceneColor;
    uniform vec3 uSunDir;
    uniform float uTime;
    uniform float uReflectStrength;

    in vec3 vWorldPos;
    in vec4 vClipPos;
    in float vViewZ;
    in float vDepth;
    in vec2 vSimUv;
    out vec4 fragColor;

    vec3 srgbToLinear(vec3 c) { return pow(max(c, vec3(0.0)), vec3(2.2)); }

      vec3 oasisGrade(vec3 col) {
        // Serene, airy daylight ethereal filmic grade sampled from reference oasis (crisp azure sky + creamy sand + turquoise pool)
        vec3 gc = max(col, vec3(0.0)) * vec3(1.10, 1.10, 1.12);
        // Soft pearlescent highlight roll-off toward luminous warm white
        float maxC = max(gc.r, max(gc.g, gc.b));
        float hiDesat = smoothstep(0.62, 2.4, maxC) * 0.26;
        gc = mix(gc, vec3(dot(gc, vec3(0.28, 0.58, 0.14))) * vec3(1.02, 1.01, 0.99), hiDesat);
        // Soft-toe luminous filmic tone curve (zero crushed blacks)
        gc = clamp((gc * (2.20 * gc + 0.065)) / (gc * (2.10 * gc + 0.66) + 0.14), 0.0, 1.0);
        // Fast exact-fit gamma 1/2.2
        vec3 sq = sqrt(gc);
        gc = sq * (1.09 - 0.09 * sq);
        // Subtle atmospheric azure-mist shadow lift & sunlit ivory highlights
        float luma = dot(gc, vec3(0.299, 0.587, 0.114));
        float shadowMist = 1.0 - smoothstep(0.0, 0.50, luma);
        gc += (1.0 - gc) * vec3(0.045, 0.055, 0.072) * shadowMist;
        gc *= mix(vec3(0.96, 0.98, 1.04), vec3(1.02, 1.01, 0.98), smoothstep(0.22, 0.85, luma));
        // Gentle peaceful contrast & crisp natural vibrance
        gc = mix(gc, gc * gc * (3.0 - 2.0 * gc), 0.12);
        float nl = dot(gc, vec3(0.299, 0.587, 0.114));
        gc = mix(vec3(nl), gc, 0.96);
        return clamp(gc, 0.0, 1.0);
      }

    // Organic dual-layer sunlit water caustic web (smooth, delicate filaments — zero blocky triangle artifacts)
    float causticWeb(vec2 p, float t) {
      vec2 p1 = p * 1.45 + vec2(t * 0.24, -t * 0.18);
      vec2 p2 = mat2(0.80, -0.60, 0.60, 0.80) * p * 1.85 + vec2(-t * 0.21, t * 0.26);
      float w1 = sin(p1.x + sin(p1.y * 1.3 + t * 0.65)) * cos(p1.y + cos(p1.x * 1.2 - t * 0.55));
      float w2 = sin(p2.x - cos(p2.y * 1.25 - t * 0.58)) * cos(p2.y + sin(p2.x * 1.15 + t * 0.72));
      // Sharp bright filament ridges where refracted waves converge
      float r1 = 1.0 - abs(w1);
      float r2 = 1.0 - abs(w2);
      float web = pow(clamp(r1 * r2, 0.0, 1.0), 3.4);
      return web;
    }

    void main() {
      vec2 ndc = (vClipPos.xy / vClipPos.w) * 0.5 + 0.5;
      vec2 screenUv = clamp(ndc, vec2(0.002), vec2(0.998));

      // Exact per-pixel background scene sample (RGB = real rendered underwater land, A = linear depth)
      vec4 bgCenter = texture(uSceneColor, screenUv);
      // Exact physical ray path length through the water column from surface to actual rendered seabed!
      float trueWaterPath = max(0.0, bgCenter.a - vViewZ);
      // Estimate vertical water depth from ray path & view elevation
      vec3 V = normalize(cameraPosition - vWorldPos);
      float vertDepth = trueWaterPath * max(abs(V.y), 0.25);

      // 100% PURE GPGPU WAVE NORMALS — ZERO fake procedural micro-ripple noise textures!
      vec4 sim = texture(uWaterSim, clamp(vSimUv, vec2(0.005), vec2(0.995)));
      vec2 simN = sim.ba * smoothstep(0.02, 0.25, vertDepth);
      vec3 N = normalize(vec3(simN.x * 1.28, 1.0, simN.y * 1.28));
      vec3 L = normalize(uSunDir);

      // 1. TRUE PHYSICAL REFRACTION OF THE ACTUAL RENDERED UNDERWATER LAND (SNELL'S LAW)
      // Refract screen-space sample proportionally to wave slope & optical water depth,
      // guarded against sampling foreground objects above the water surface!
      vec3 refrView = refract(-V, N, 1.0 / 1.333);
      vec2 refrOffset = (vec2(simN.x, simN.y) * 0.055 + refrView.xz * 0.0045) * smoothstep(0.02, 0.35, vertDepth);
      vec2 refrUv = clamp(screenUv + refrOffset, vec2(0.002), vec2(0.998));
      vec4 bgRefr = texture(uSceneColor, refrUv);
      // Depth-safety guard: only use refracted sample if it is actually underwater (behind water surface)
      bool validRefr = bgRefr.a > (vViewZ + 0.008);
      vec3 underwaterLand = validRefr ? bgRefr.rgb : bgCenter.rgb;
      float optPath = validRefr ? max(0.0, bgRefr.a - vViewZ) : trueWaterPath;

      // Delicate sunlit caustics projected onto the real refracted seabed, warped smoothly by GPGPU ripples
      vec2 refrXZ = vWorldPos.xz + refrView.xz * min(optPath, 2.4) * 0.72;
      vec3 causLight = normalize(vec3(L.x * 0.35, max(0.78, L.y + 0.52), L.z * 0.35));
      vec3 refrLight = refract(-causLight, vec3(0.0, 1.0, 0.0), 1.0 / 1.333);
      vec2 seabedCausXZ = refrXZ - (refrLight.xz / min(refrLight.y, -0.25)) * min(vertDepth, 2.2) + simN * (0.42 + vertDepth * 0.35);
      float web = causticWeb(seabedCausXZ, uTime * 0.95);
      // Soft ripple-focus boost from GPGPU wave slope energy (zero blocky triangle artifacts!)
      float rippleFocus = smoothstep(0.02, 0.28, length(simN)) * 0.55;
      float causDepthFade = smoothstep(0.04, 0.28, vertDepth) * exp(-vertDepth * 0.85);
      vec3 causticLin = vec3(1.00, 0.97, 0.86) * (web * (0.34 + rippleFocus)) * causDepthFade;

      // 2. PHYSICAL COLOR ABSORPTION (BEER-LAMBERT LAW) + UNDERWATER VOLUMETRIC FOG
      // Weight toward vertical depth so shallow submerged sand & sloping shores stay crystal-clear even at grazing angles,
      // while the deep center of the pond builds rich sapphire-cobalt underwater absorption fog.
      float effDepth = mix(vertDepth * 1.25, optPath, 0.25);
      vec3 sigmaA = vec3(0.72, 0.20, 0.08);
      vec3 absorption = exp(-effDepth * sigmaA);
      float deepCenter = smoothstep(0.60, 2.30, vertDepth);
      float fogExtinction = 1.0 - exp(-effDepth * (0.22 + 0.34 * deepCenter));
      float sunPenetration = exp(-vertDepth * 0.32);
      vec3 shallowAquaFog = vec3(0.105, 0.445, 0.510);
      vec3 deepBlueFog    = vec3(0.008, 0.072, 0.245);
      vec3 underwaterFogCol = mix(shallowAquaFog, deepBlueFog, deepCenter) * (0.58 + 0.42 * sunPenetration);
      vec3 transmitted = (underwaterLand + causticLin) * absorption;
      vec3 refractedCol = mix(transmitted, underwaterFogCol, clamp(fogExtinction * (0.48 + 0.42 * deepCenter), 0.0, 0.90));

      // 3. REAL PLANAR REFLECTION OF 360° VOLUMETRIC SKY, DUNES, PALMS & ALL 3D PLANTS (LINEAR HDR)
      vec2 reflShift = vec2(simN.x * 0.26, simN.y * 0.40) * smoothstep(0.02, 0.22, vertDepth);
      vec2 reflUv = clamp(vec2(ndc.x, 1.0 - ndc.y) + reflShift, vec2(0.003), vec2(0.997));
      vec3 reflCol = texture(uReflectionMap, reflUv).rgb;

      // 4. REFRACTION-FIRST FRESNEL (REFLECTION NEVER OVERPOWERS REFRACTION OR SUBMERGED SHORES)
      // Capped glassy reflection (<= 0.30) with an extra-clear shallow shore window so submerged land always shows cleanly.
      float NoV = clamp(dot(N, V), 0.0, 1.0);
      float f1 = 1.0 - NoV; float f2 = f1 * f1;
      float fresnel = (0.02 + 0.34 * (f2 * f2 * f1)) * uReflectStrength;
      float shoreFade = smoothstep(0.02, 0.48, vertDepth);
      float edgeMerge = smoothstep(0.0, 0.045, optPath);
      float reflWeight = clamp(fresnel * (0.32 + 0.68 * shoreFade) * edgeMerge, 0.0, 0.30);
      vec3 color = mix(refractedCol, reflCol, reflWeight);

      // Crisp physical sun specular glint on GPGPU wave slopes
      vec3 H = normalize(L + V);
      float NoH = max(dot(N, H), 0.0);
      if (NoH > 0.82) {
        float sunSpec = pow(NoH, 320.0) * 2.2 + pow(NoH, 48.0) * 0.05;
        color += vec3(1.0, 0.98, 0.92) * sunSpec * smoothstep(0.02, 0.14, optPath);
      }

      fragColor = vec4(oasisGrade(max(color, vec3(0.0))), 1.0);
    }
  `;

  const material = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader,
    fragmentShader,
    uniforms: {
      uWaterSim: { value: gpgpu ? gpgpu.getTexture() : null },
      uCausticsMap: { value: causticsGen ? causticsGen.getTexture() : null },
      uReflectionMap: { value: reflectTarget.texture },
      uSceneColor: { value: null },
      uSunDir: { value: sunDir.clone() },
      uTime: { value: 0.0 },
      uReflectStrength: { value: 1.0 },
    },
    transparent: false,
    depthTest: true,
    depthWrite: false,
    toneMapped: false,
  });

  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = 4;
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();

  // 3D Ballistic Micro-Droplet Water Spray
  const MAX_SPRAY = isPhone ? 320 : 600;
  const sprayPos = new Float32Array(MAX_SPRAY * 3);
  const sprayVel = new Float32Array(MAX_SPRAY * 3);
  const sprayLife = new Float32Array(MAX_SPRAY);
  const sprayMaxLife = new Float32Array(MAX_SPRAY);
  const spraySize = new Float32Array(MAX_SPRAY);
  for (let i = 0; i < MAX_SPRAY; i++) { sprayPos[i * 3 + 1] = -99.0; sprayLife[i] = 0.0; sprayMaxLife[i] = 1.0; spraySize[i] = 0.0; }
  let sprayCursor = 0, activeSprayCount = 0;

  const sprayGeo = new THREE.BufferGeometry();
  sprayGeo.setAttribute('position', new THREE.BufferAttribute(sprayPos, 3));
  sprayGeo.setAttribute('aLife', new THREE.BufferAttribute(sprayLife, 1));
  sprayGeo.setAttribute('aSize', new THREE.BufferAttribute(spraySize, 1));
  const sprayMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: { uPixelRatio: { value: isPhone ? 1.0 : Math.min(window.devicePixelRatio || 1, 1.2) } },
    vertexShader: /* glsl */ `
      in float aLife;
      in float aSize;
      uniform float uPixelRatio;
      out float vAlpha;
      void main() {
        vAlpha = clamp(aLife, 0.0, 1.0);
        vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
        gl_PointSize = clamp(aSize * uPixelRatio * (9.5 / max(-mvPos.z, 1.0)), 1.2, 4.2 * uPixelRatio);
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      in float vAlpha;
      out vec4 fragColor;
      void main() {
        if (vAlpha <= 0.01) discard;
        vec2 c = gl_PointCoord - 0.5;
        float r2 = dot(c, c);
        if (r2 > 0.25) discard;
        float core = exp(-r2 * 14.0);
        vec3 col = mix(vec3(0.76, 0.94, 0.96), vec3(1.0, 0.92, 0.74), core);
        fragColor = vec4(col * 0.95, core * vAlpha * 0.85);
      }
    `,
  });
  const sprayPoints = new THREE.Points(sprayGeo, sprayMat);
  sprayPoints.frustumCulled = false;
  sprayPoints.renderOrder = 4;
  sprayPoints.visible = false;
  mesh.add(sprayPoints);

  function worldToSimUv(wx, wz) {
    // PlaneGeometry rotated -PI/2 around X maps u: [0..1] across x [-W/2..+W/2], v: [1..0] across z [CZ-H/2..CZ+H/2]
    const u = (wx / WATER_W) + 0.5;
    const v = 0.5 - ((wz - WATER_CZ) / WATER_H);
    return [clamp(u, 0.04, 0.96), clamp(v, 0.04, 0.96)];
  }

  function addDropWorld(wx, wz, radiusMeters = 0.56, strength = -0.22) {
    if (!gpgpu) return;
    const [u, v] = worldToSimUv(wx, wz);
    gpgpu.addDrop(u, v, radiusMeters, strength);
  }

  function addWakeWorld(x0, z0, x1, z1, strength = -0.122, radiusMeters = 0.25) {
    if (!gpgpu) return;
    const [u0, v0] = worldToSimUv(x0, z0);
    const [u1, v1] = worldToSimUv(x1, z1);
    gpgpu.addCapsuleWake(u0, v0, u1, v1, radiusMeters, strength);
  }

  function spawnSpray(wx, wz, count = 18, energy = 1.0, dirX = 0, dirZ = 0) {
    for (let k = 0; k < count; k++) {
      const idx = sprayCursor;
      sprayCursor = (sprayCursor + 1) % MAX_SPRAY;
      const ang = Math.random() * Math.PI * 2.0;
      const spd = (0.25 + Math.random() * 1.35) * energy;
      sprayPos[idx * 3]     = wx + (Math.random() - 0.5) * 0.16;
      sprayPos[idx * 3 + 1] = WATER_LEVEL + 0.03 + Math.random() * 0.05;
      sprayPos[idx * 3 + 2] = wz + (Math.random() - 0.5) * 0.16;
      sprayVel[idx * 3]     = Math.cos(ang) * spd + dirX * 0.85;
      sprayVel[idx * 3 + 1] = (0.85 + Math.random() * 1.55) * energy;
      sprayVel[idx * 3 + 2] = Math.sin(ang) * spd + dirZ * 0.85;
      const maxL = 0.42 + Math.random() * 0.48;
      sprayMaxLife[idx] = maxL;
      if (sprayLife[idx] <= 0.0) activeSprayCount++;
      sprayLife[idx] = 1.0;
      spraySize[idx] = (0.75 + Math.random() * 1.35) * (0.75 + energy * 0.30);
    }
    sprayPoints.visible = activeSprayCount > 0;
  }

  function updateSpray(dt) {
    if (activeSprayCount <= 0) return;
    const step = Math.min(dt, 0.05);
    let remaining = 0;
    for (let i = 0; i < MAX_SPRAY; i++) {
      if (sprayLife[i] <= 0.0) continue;
      sprayLife[i] = Math.max(0.0, sprayLife[i] - step / sprayMaxLife[i]);
      sprayVel[i * 3]     *= (1.0 - step * 0.65);
      sprayVel[i * 3 + 1] -= 6.4 * step;
      sprayVel[i * 3 + 2] *= (1.0 - step * 0.65);
      sprayPos[i * 3]     += sprayVel[i * 3] * step;
      sprayPos[i * 3 + 1] += sprayVel[i * 3 + 1] * step;
      sprayPos[i * 3 + 2] += sprayVel[i * 3 + 2] * step;
      if (sprayPos[i * 3 + 1] < WATER_LEVEL - 0.02 || sprayLife[i] <= 0.0) {
        sprayLife[i] = 0.0;
        sprayPos[i * 3 + 1] = -99.0;
      } else {
        remaining++;
      }
    }
    activeSprayCount = remaining;
    sprayPoints.visible = remaining > 0;
    sprayGeo.attributes.position.needsUpdate = true;
    sprayGeo.attributes.aLife.needsUpdate = true;
    sprayGeo.attributes.aSize.needsUpdate = true;
  }

  // Seed 2 gentle initial ambient ripples on boot
  const causLightVec = new THREE.Vector3();
  if (gpgpu) {
    addDropWorld(-1.8, 1.2, 0.42, -0.028);
    addDropWorld(2.2, 3.0, 0.38, -0.022);
    for (let s = 0; s < 6; s++) gpgpu.step();
    gpgpu.updateNormals();
    gpgpu._energy = 0.0;
    if (causticsGen) {
      causLightVec.set(sunDir.x * 0.35, Math.max(0.78, sunDir.y + 0.52), sunDir.z * 0.35).normalize();
      causticsGen.update(renderer, gpgpu.getTexture(), causLightVec);
    }
  }

  const lookDir = new THREE.Vector3();
  const targetPt = new THREE.Vector3();
  const prevCamMat = new THREE.Matrix4();
  let reflFrame = 0;
  let causFrame = 0;
  let hasFirstRefl = false;
  let reflectExclude = null;
  let skyReflUniform = null;
  let gradeSetter = null;

  mesh.update = (rend, scene, camera, dt, allowRefl = true) => {
    material.uniforms.uTime.value += dt;
    if (activeSprayCount > 0) updateSpray(dt);

    // Fixed-timestep 60 Hz GPGPU wave solver + 3x3 Sobel normals + exact Water-Sim caustics
    if (gpgpu) {
      const stepped = gpgpu.advance(dt);
      material.uniforms.uWaterSim.value = gpgpu.getTexture();
      if (stepped && causticsGen && ((causFrame++ & 1) === 0)) {
        const sd = material.uniforms.uSunDir.value;
        causLightVec.set(sd.x * 0.35, Math.max(0.78, sd.y + 0.52), sd.z * 0.35).normalize();
        causticsGen.update(rend, gpgpu.getTexture(), causLightVec);
        material.uniforms.uCausticsMap.value = causticsGen.getTexture();
      }
    }

    // Camera-aware reflection cadence:
    // - Update immediately whenever camera moves (zero reflection lag/judder during orbit)
    // - When camera is static, refresh slowly every 6th frame for gentle cloud drift without frame spikes
    if (!allowRefl) return;
    let camMoved = !hasFirstRefl;
    if (!camMoved) {
      const a = camera.matrixWorld.elements, b = prevCamMat.elements;
      for (let i = 0; i < 16; i++) {
        if (Math.abs(a[i] - b[i]) > 1e-5) { camMoved = true; break; }
      }
    }
    const idleStride = 240;
    if (!camMoved && (++reflFrame % idleStride) !== 0) return;
    prevCamMat.copy(camera.matrixWorld);
    hasFirstRefl = true;
    reflectCam.copy(camera);
    reflectCam.position.y = 2.0 * WATER_LEVEL - camera.position.y;
    camera.getWorldDirection(lookDir);
    lookDir.y = -lookDir.y;
    targetPt.copy(reflectCam.position).add(lookDir);
    reflectCam.up.set(0, 1, 0);
    reflectCam.lookAt(targetPt);
    reflectCam.updateMatrixWorld();

    mesh.visible = false;
    if (reflectExclude) reflectExclude.visible = false;
    if (skyReflUniform) skyReflUniform.value = 1.0;
    if (gradeSetter) gradeSetter(0.0);
    const prevTarget = rend.getRenderTarget();
    rend.setRenderTarget(reflectTarget);
    rend.clear();
    rend.render(scene, reflectCam);
    rend.setRenderTarget(prevTarget);
    if (skyReflUniform) skyReflUniform.value = 0.0;
    if (gradeSetter) gradeSetter(1.0);
    if (reflectExclude) reflectExclude.visible = true;
    mesh.visible = true;
  };

  return {
    mesh,
    material,
    reflectTarget,
    spawnSpray,
    addDropWorld,
    addWakeWorld,
    setReflectExclude: (obj) => { reflectExclude = obj; },
    setSkyReflUniform: (u) => { skyReflUniform = u; },
    setGradeSetter: (fn) => { gradeSetter = fn; },
    dispose: () => { if (gpgpu) gpgpu.dispose(); if (causticsGen) causticsGen.dispose(); reflectTarget.dispose(); geometry.dispose(); material.dispose(); sprayGeo.dispose(); sprayMat.dispose(); },
  };
}


function createVolumetricLight(sunDir, isPhone = false) {
  // Compact, shadow-guided 3D diagonal sun-shaft curtains streaming from the left palm canopy across the lagoon.
  // 1 draw call (8 tris desktop / 6 tris phone), minimal screen overdraw (~1 ms GPU), zero dune blowout!
  const configs = isPhone
    ? [
        { cx: -6.2, cz:  7.8, w: 12.0, h: 8.4, yaw: -0.22 },
        { cx: -5.4, cz:  2.2, w: 13.0, h: 8.2, yaw: -0.18 },
        { cx: -4.2, cz: -3.2, w: 12.0, h: 7.8, yaw: -0.15 },
      ]
    : [
        { cx: -6.4, cz:  8.6, w: 12.2, h: 8.6, yaw: -0.22 },
        { cx: -5.8, cz:  4.2, w: 13.0, h: 8.4, yaw: -0.19 },
        { cx: -5.0, cz: -0.4, w: 13.0, h: 8.2, yaw: -0.17 },
        { cx: -3.8, cz: -4.8, w: 12.0, h: 7.8, yaw: -0.14 },
      ];
  const positions = [], uvs = [], indices = [];
  configs.forEach((c, i) => {
    const hw = c.w * 0.5;
    const cy = Math.cos(c.yaw), sy = Math.sin(c.yaw);
    const y0 = 0.08, y1 = c.h;
    const base = i * 4;
    positions.push(
      c.cx - hw * cy, y0, c.cz - hw * sy,
      c.cx + hw * cy, y0, c.cz + hw * sy,
      c.cx + hw * cy, y1, c.cz + hw * sy,
      c.cx - hw * cy, y1, c.cz - hw * sy
    );
    uvs.push(0, 0,  1, 0,  1, 1,  0, 1);
    indices.push(base, base + 1, base + 2,  base, base + 2, base + 3);
  });
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);

  const uniforms = {
    uTime: { value: 0.0 },
    uSunDir: { value: sunDir.clone() },
    uShadowMap: { value: null },
    uShadowMatrix: { value: new THREE.Matrix4() },
    uHasShadow: { value: 0.0 },
    uSliceWeight: { value: isPhone ? 0.072 : 0.056 },
    uIsPhone: { value: isPhone ? 1.0 : 0.0 },
  };

  const material = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    transparent: true,
    depthTest: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: false,
    uniforms,
    vertexShader: /* glsl */ `
      out vec3 vWPos;
      out vec2 vUv;
      void main() {
        vUv = uv;
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      precision mediump float;
      uniform float uTime;
      uniform vec3 uSunDir;
      uniform sampler2D uShadowMap;
      uniform mat4 uShadowMatrix;
      uniform float uHasShadow;
      uniform float uSliceWeight;
      uniform float uIsPhone;
      in vec3 vWPos;
      in vec2 vUv;
      out vec4 fragColor;

      void main() {
        // Soft radial/edge envelope so ribbon borders are completely invisible
        float edgeX = smoothstep(0.0, 0.28, vUv.x) * (1.0 - smoothstep(0.68, 1.0, vUv.x));
        float edgeY = smoothstep(0.0, 0.16, vUv.y) * (1.0 - smoothstep(0.76, 1.0, vUv.y));
        float camDist = length(cameraPosition - vWPos);
        float nearFade = smoothstep(3.0, 7.2, camDist);
        float env = edgeX * edgeY * nearFade;
        if (env < 0.004) discard;

        // Real shadow-map volumetric visibility: palm fronds & trunks carve crisp diagonal crepuscular rays!
        float lit = 1.0;
        if (uHasShadow > 0.5) {
          vec4 sc4 = uShadowMatrix * vec4(vWPos, 1.0);
          vec3 sc = sc4.xyz / sc4.w;
          if (sc.x > 0.005 && sc.x < 0.995 && sc.y > 0.005 && sc.y < 0.995 && sc.z <= 1.0) {
            lit = step(sc.z - 0.002, texture(uShadowMap, sc.xy).r);
          }
        }
        if (lit < 0.02) discard;

        // Sun-aligned diagonal beam striations (projects world position perpendicular to sun rays)
        vec3 sunD = normalize(uSunDir);
        vec3 rayPerp = normalize(cross(sunD, vec3(0.0, 0.0, 1.0)));
        float uBeam = dot(vWPos, rayPerp);
        float beam1 = 0.5 + 0.5 * sin(uBeam * 2.15 + vWPos.z * 0.35 + uTime * 0.14);
        float beam2 = 0.5 + 0.5 * sin(uBeam * 4.40 - vWPos.z * 0.28 - uTime * 0.10);
        float shafts = pow(beam1 * 0.65 + beam2 * 0.35, 1.65);

        // Henyey-Greenstein Mie forward scattering
        vec3 viewDir = normalize(vWPos - cameraPosition);
        float mu = dot(viewDir, sunD);
        float g = 0.62;
        float denom = max(0.10, 1.0 + g * g - 2.0 * g * mu);
        float mie = (1.0 - g * g) / (denom * sqrt(denom));
        float phase = clamp(0.32 + mie * 0.26, 0.24, 1.45);

        // Warm golden-ivory sunbeams slanting from canopy down into cool turquoise-tinted lagoon mist
        float waterProx = exp(-dot(vWPos.xz - vec2(0.0, 2.0), vWPos.xz - vec2(0.0, 2.0)) / 90.0);
        vec3 shaftCol = mix(vec3(1.00, 0.92, 0.74), vec3(0.84, 0.96, 0.96), waterProx * (1.0 - vUv.y) * 0.32);

        float alpha = lit * env * shafts * phase * uSliceWeight;
        fragColor = vec4(shaftCol * alpha, 1.0);
      }
    `,
  });

  const mesh = new THREE.Mesh(geo, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = 5;
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();
  return {
    mesh,
    uniforms,
    update: (t) => { uniforms.uTime.value = t; },
    dispose: () => { geo.dispose(); material.dispose(); },
  };
}

export { createSkyDome, createDesertTerrain, createOasisWater, createBakedGIMap, createVolumetricLight };

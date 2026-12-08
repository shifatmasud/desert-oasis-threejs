import * as THREE from 'three';
import { WATER_LEVEL, SUN_DIRECTION, clamp, smoothstep, REAL_SCANS, getTerrainHeight } from './assets.js';
import { GPGPUWater, CausticsGenerator } from './gpgpuWater.js';

function createSkyDome(sunDir, isLowEnd = false) {
  const vertexShader = /* glsl */ `
    out vec3 vWorldDir;
    void main() {
      vec4 worldPos = modelMatrix * vec4(position, 1.0);
      vWorldDir = normalize(position);
      gl_Position = projectionMatrix * viewMatrix * worldPos;
    }
  `;
  const fragmentShader = /* glsl */ `
    precision mediump float;
    uniform vec3 uSunDir;
    uniform float uTime;
    uniform float uFastRefl;
    uniform float uExposure;
    in vec3 vWorldDir;
    out vec4 fragColor;

    float phaseHG(float mu, float g) {
      float d = 1.0 + g * g - 2.0 * g * clamp(mu, -1.0, 1.0);
      return (1.0 - g * g) / (12.5663706 * d * sqrt(d));
    }
    vec3 acesTone(vec3 x) {
      x *= uExposure * 0.88;
      vec3 mapped = clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
      return sqrt(mapped);
    }

    void main() {
      vec3 dir = normalize(vWorldDir);
      vec3 sunD = normalize(uSunDir);
      float y = max(0.001, dir.y);
      float mu = dot(dir, sunD);

      // Clean golden-hour desert twilight sky (linearized constants, zero pow() per pixel)
      vec3 colHorizon  = vec3(0.904, 0.643, 0.478);
      vec3 colRose     = vec3(0.696, 0.464, 0.439);
      vec3 colLavender = vec3(0.513, 0.377, 0.425);
      vec3 colZenith   = vec3(0.264, 0.214, 0.319);

      float elev = clamp(y / 0.36, 0.0, 1.0);
      vec3 skyCol = mix(colHorizon, colRose, smoothstep(0.0, 0.34, elev));
      skyCol = mix(skyCol, colLavender, smoothstep(0.28, 0.72, elev));
      skyCol = mix(skyCol, colZenith, smoothstep(0.66, 1.0, elev));

      // Mie forward-scattering golden solar aureole & subtle analytical sunbeam rays
      float hgMie = phaseHG(mu, 0.68);
      float horizonBelt = exp(-y * 4.8);
      float sunAzim = smoothstep(-0.2, 0.95, mu);
      float rayMod = 1.0;
      if (uFastRefl < 0.5) {
        vec3 delta = dir - sunD;
        float ang = atan(delta.y, delta.x + delta.z * 0.5);
        rayMod = 0.88 + 0.12 * sin(ang * 12.0 + 1.0) * cos(ang * 6.0 - 0.4);
      }
      skyCol += vec3(1.0, 0.716, 0.349) * (sunAzim * 0.46 + clamp(hgMie * 0.44, 0.0, 0.68)) * horizonBelt * rayMod;
      skyCol = max(skyCol, vec3(0.0)) * 1.18;

      fragColor = vec4(uFastRefl > 0.5 ? skyCol : acesTone(skyCol), 1.0);
    }
  `;
  const mesh = new THREE.Mesh(
    new THREE.SphereGeometry(260, isLowEnd ? 18 : 24, isLowEnd ? 12 : 16),
    new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader,
      fragmentShader,
      uniforms: {
        uSunDir: { value: sunDir.clone() },
        uTime: { value: 0.0 },
        uFastRefl: { value: 0.0 },
        uExposure: { value: 1.06 },
      },
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      toneMapped: false,
    })
  );
  mesh.frustumCulled = false;
  mesh.renderOrder = -1000;
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();
  mesh.update = (dt) => { mesh.material.uniforms.uTime.value += dt; };
  return mesh;
}

function createDesertTerrain(sunDir, isLowEnd = false) {
  const geometry = new THREE.PlaneGeometry(230, 185, isLowEnd ? 60 : 88, isLowEnd ? 48 : 72);
  geometry.rotateX(-Math.PI * 0.5);
  geometry.translate(0.0, 0.0, -52.0);

  const pos = geometry.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    pos.setY(i, getTerrainHeight(pos.getX(i), pos.getZ(i)));
  }
  pos.needsUpdate = true;
  geometry.computeVertexNormals();

  // Soft directional palm & bank shadow casters baked into vertex AO (zero shadow-map GPU/CPU cost!)
  const shadowCasters = [
    { x: -6.55, z: 10.6, r: 4.8 }, { x: 6.55, z: 10.4, r: 4.8 },
    { x: -12.6, z: 3.2, r: 3.6 },  { x: -10.6, z: -1.8, r: 4.0 },
    { x: -8.4, z: -6.4, r: 3.2 },  { x: -6.4, z: -8.6, r: 3.6 },
    { x: 6.6, z: -8.4, r: 3.6 },   { x: 8.8, z: -6.2, r: 3.2 },
    { x: 10.8, z: -1.8, r: 4.0 },  { x: 12.4, z: 3.6, r: 3.6 },
  ];
  // Project shadows along -sunDir horizontally
  const shDirX = -sunDir.x / Math.max(sunDir.y, 0.25);
  const shDirZ = -sunDir.z / Math.max(sunDir.y, 0.25);

  const colors = new Float32Array(pos.count * 3);
  const colDeepBed   = new THREE.Color('#7a947a');
  const colMidBed    = new THREE.Color('#c2aa7a');
  const colSubmerged = new THREE.Color('#d6b680');
  const colWetShore  = new THREE.Color('#c29460');
  const colMidSlope  = new THREE.Color('#efc482');
  const colSunCrest  = new THREE.Color('#fbd89c');
  const tmp = new THREE.Color();

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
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

    // Soft baked directional shadow from palm crowns & shore understory
    let sh = 0.0;
    if (y > -0.05 && z > -14.0 && z < 19.0) {
      for (let c = 0; c < shadowCasters.length; c++) {
        const sc = shadowCasters[c];
        const cx = sc.x + shDirX * 1.35;
        const cz = sc.z + shDirZ * 1.35;
        const dx = (x - cx) / (sc.r * 1.25);
        const dz = (z - cz) / (sc.r * 0.85);
        const d2 = dx * dx + dz * dz;
        if (d2 < 1.0) sh = Math.max(sh, (1.0 - d2) * 0.42);
      }
    }
    const shMul = 1.0 - sh;
    colors[i * 3] = tmp.r * shMul;
    colors[i * 3 + 1] = tmp.g * shMul;
    colors[i * 3 + 2] = tmp.b * shMul;
  }
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));

  const material = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexColors: true,
    toneMapped: false,
    uniforms: {
      uSunDir: { value: sunDir.clone() },
      uSandDiff: { value: REAL_SCANS.sandDiff },
      uDuneRippleNor: { value: REAL_SCANS.duneRippleNor },
      uExposure: { value: 1.06 },
    },
    vertexShader: /* glsl */ `
      out vec3 vColor;
      out vec3 vWPos;
      out vec3 vWNorm;
      void main() {
        vColor = color;
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWPos = wp.xyz;
        vWNorm = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      precision mediump float;
      uniform vec3 uSunDir;
      uniform sampler2D uSandDiff;
      uniform sampler2D uDuneRippleNor;
      uniform float uExposure;
      in vec3 vColor;
      in vec3 vWPos;
      in vec3 vWNorm;
      out vec4 fragColor;

      void main() {
        vec3 scanSand = texture(uSandDiff, vWPos.xz * 0.65).rgb;
        float sandLuma = dot(scanSand, vec3(0.299, 0.587, 0.114));
        float microTint = mix(0.86, 1.14, clamp((sandLuma - 0.22) * 2.1 + 0.5, 0.0, 1.0));
        vec3 albedo = vColor * microTint;

        vec3 ripN = texture(uDuneRippleNor, vWPos.xz * 0.30).xyz * 2.0 - 1.0;
        vec3 wN = normalize(vWNorm + vec3(ripN.x * 0.14, 0.0, ripN.y * 0.14));
        float ndl = dot(wN, uSunDir);

        vec3 hemi = mix(vec3(0.56, 0.35, 0.18), vec3(0.68, 0.52, 0.68), wN.y * 0.5 + 0.5) * 0.92;
        vec3 direct = vec3(1.0, 0.74, 0.42) * max(ndl, 0.0) * 1.48;

        // Warm dusty rose-taupe dune slip-face shadow
        float slipMask = 1.0 - smoothstep(0.16, 0.34, ndl);
        float duneMask = smoothstep(0.35, 1.8, vWPos.y) * smoothstep(-10.5, -19.0, vWPos.z);
        float totalDuneShadow = clamp(slipMask * duneMask, 0.0, 1.0);
        float shadowGrad = clamp(ndl * 1.9 + 0.50, 0.0, 1.0);
        vec3 duneShadowCol = mix(vec3(0.34, 0.23, 0.25), vec3(0.52, 0.37, 0.36), shadowGrad);
        direct *= mix(1.0, 0.08, totalDuneShadow);
        hemi = mix(hemi, duneShadowCol, totalDuneShadow * 0.86);

        float crestSun = smoothstep(0.35, 0.82, ndl) * duneMask;
        direct += vec3(0.22, 0.15, 0.06) * crestSun;

        // Capillary wet-shore darkening
        float wetY = vWPos.y;
        float dampBand = (1.0 - smoothstep(-0.04, 0.36, wetY)) * smoothstep(-0.65, -0.04, wetY);
        float soakCore = (1.0 - smoothstep(-0.02, 0.14, wetY)) * smoothstep(-0.45, -0.02, wetY);
        float wetMul = 1.0 - dampBand * 0.32 - soakCore * 0.14;

        float fgSunBeach = smoothstep(5.0, 11.5, vWPos.z) * smoothstep(0.05, 0.28, wetY);
        vec3 col = albedo * ((direct + hemi) * wetMul + vec3(0.26, 0.17, 0.06) * fgSunBeach);

        // Warm golden-hour aerial haze
        float dist = length(cameraPosition - vWPos);
        float aerial = smoothstep(34.0, 155.0, dist) * 0.24;
        col = mix(col, vec3(0.82, 0.49, 0.32), aerial);

        col *= uExposure * 0.88;
        col = clamp((col * (2.51 * col + 0.03)) / (col * (2.43 * col + 0.59) + 0.14), 0.0, 1.0);
        fragColor = vec4(sqrt(col), 1.0);
      }
    `,
  });

  const mesh = new THREE.Mesh(geometry, material);
  mesh.receiveShadow = false;
  mesh.castShadow = false;
  mesh.frustumCulled = false;
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();
  return mesh;
}

function createOasisWater(sunDir, renderer, isLowEnd = false) {
  const WATER_W = 30.0, WATER_H = 26.0, WATER_CZ = 2.0;
  const segs = isLowEnd ? 32 : 48;
  const geometry = new THREE.PlaneGeometry(WATER_W, WATER_H, segs, segs);
  geometry.rotateX(-Math.PI * 0.5);
  geometry.translate(0.0, WATER_LEVEL, WATER_CZ);

  const pos = geometry.attributes.position;
  const depths = new Float32Array(pos.count);
  for (let i = 0; i < pos.count; i++) {
    depths[i] = Math.max(0.0, WATER_LEVEL - getTerrainHeight(pos.getX(i), pos.getZ(i)));
  }
  geometry.setAttribute('aDepth', new THREE.BufferAttribute(depths, 1));

  const gpgpu = renderer ? new GPGPUWater(renderer, isLowEnd ? 128 : 160, WATER_W, WATER_H) : null;
  const causticsGen = renderer ? new CausticsGenerator(new THREE.PlaneGeometry(2, 2, isLowEnd ? 28 : 44, isLowEnd ? 28 : 44), isLowEnd ? 128 : 256) : null;

  const isPortrait = typeof window !== 'undefined' && window.innerHeight > window.innerWidth;
  // UnsignedByteType cuts reflection VRAM & bandwidth in half while keeping smooth linear filtering
  const reflW = isLowEnd ? (isPortrait ? 160 : 256) : 320;
  const reflH = isLowEnd ? (isPortrait ? 280 : 144) : 180;
  const reflectTarget = new THREE.WebGLRenderTarget(reflW, reflH, {
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    type: THREE.UnsignedByteType,
  });
  const reflectCam = new THREE.PerspectiveCamera();

  const vertexShader = /* glsl */ `
    in float aDepth;
    uniform sampler2D uWaterSim;
    out vec3 vWorldPos;
    out vec4 vClipPos;
    out float vDepth;
    out vec2 vSimUv;
    void main() {
      vDepth = aDepth;
      vSimUv = uv;
      vec3 p = position;
      float waveMask = smoothstep(0.08, 0.45, aDepth);
      vec4 sim = texture(uWaterSim, uv);
      p.y += sim.r * 0.16 * waveMask;
      vec4 worldPos = modelMatrix * vec4(p, 1.0);
      vWorldPos = worldPos.xyz;
      vClipPos = projectionMatrix * viewMatrix * worldPos;
      gl_Position = vClipPos;
    }
  `;

  const fragmentShader = /* glsl */ `
    precision mediump float;
    uniform sampler2D uWaterSim;
    uniform sampler2D uCausticsMap;
    uniform sampler2D uReflectionMap;
    uniform vec3 uSunDir;
    uniform float uTime;
    uniform float uReflectStrength;
    uniform float uExposure;

    in vec3 vWorldPos;
    in vec4 vClipPos;
    in float vDepth;
    in vec2 vSimUv;
    out vec4 fragColor;

    vec3 acesTone(vec3 x) {
      x *= uExposure * 0.88;
      vec3 mapped = clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
      return sqrt(mapped);
    }

    void main() {
      if (vDepth <= 0.004) discard;
      vec2 ndc = (vClipPos.xy / vClipPos.w) * 0.5 + 0.5;
      vec3 V = normalize(cameraPosition - vWorldPos);
      float vertDepth = max(0.0, vDepth);
      float optPath = vertDepth / max(abs(V.y), 0.28);

      // 100% pure GPGPU wave normals
      vec4 sim = texture(uWaterSim, clamp(vSimUv, vec2(0.005), vec2(0.995)));
      vec2 simN = sim.ba * smoothstep(0.02, 0.25, vertDepth);
      vec3 N = normalize(vec3(simN.x * 1.28, 1.0, simN.y * 1.28));
      vec3 L = normalize(uSunDir);

      // Analytical refracted submerged sand basin floor (eliminates full-screen refractRT copy pass!)
      vec3 refrView = refract(-V, N, 1.0 / 1.333);
      vec2 refrXZ = vWorldPos.xz + refrView.xz * min(optPath, 2.4) * 0.78;
      float bedMottle = 0.92 + 0.08 * sin(refrXZ.x * 1.4 + sin(refrXZ.y * 1.1)) * cos(refrXZ.y * 1.3);
      vec3 colDeep = vec3(0.18, 0.27, 0.20);
      vec3 colMid  = vec3(0.49, 0.39, 0.21);
      vec3 colShal = vec3(0.64, 0.48, 0.25);
      vec3 underwaterLand = mix(colDeep, colMid, smoothstep(3.2, 1.1, vertDepth));
      underwaterLand = mix(underwaterLand, colShal, smoothstep(1.1, 0.15, vertDepth)) * bedMottle * 1.15;

      // Exact Water-Sim CausticsGenerator projected onto the refracted seabed
      vec3 causLight = normalize(vec3(L.x * 0.35, max(0.78, L.y + 0.52), L.z * 0.35));
      vec3 refrLight = refract(-causLight, vec3(0.0, 1.0, 0.0), 1.0 / 1.333);
      vec2 refrSimUv = vec2(refrXZ.x / 30.0 + 0.5, 0.5 - (refrXZ.y - 2.0) / 26.0);
      vec2 poolXZ = vec2(refrSimUv.x * 2.0 - 1.0, 1.0 - refrSimUv.y * 2.0);
      vec2 causticsUv = clamp((poolXZ - refrLight.xz / refrLight.y) * 0.5 + 0.5, vec2(0.02), vec2(0.98));
      float cG = texture(uCausticsMap, causticsUv).r;
      vec3 rawCaus = vec3(max(0.0, cG - 0.236));
      vec3 softCaus = (rawCaus * 1.35) / (vec3(1.0) + rawCaus * 2.25);
      float simInner = smoothstep(0.08, 0.16, min(min(vSimUv.x, 1.0 - vSimUv.x), min(vSimUv.y, 1.0 - vSimUv.y)));
      vec3 causticLin = softCaus * vec3(1.0, 0.79, 0.46) * exp(-optPath * 0.28) * smoothstep(0.04, 0.26, optPath) * simInner;

      // Beer-Lambert optical absorption + underwater turquoise-teal fog
      vec3 absorption = exp(-optPath * vec3(0.76, 0.18, 0.14));
      float fogExtinction = 1.0 - exp(-optPath * 0.26);
      float sunPenetration = exp(-vertDepth * 0.28);
      vec3 underwaterFogCol = vec3(0.012, 0.175, 0.205) * (0.52 + 0.48 * sunPenetration);
      vec3 refractedCol = mix((underwaterLand + causticLin) * absorption, underwaterFogCol, fogExtinction * 0.68);

      // Planar reflection (sRGB UnsignedByte -> linearized cleanly)
      vec2 reflShift = vec2(simN.x * 0.26, simN.y * 0.40) * smoothstep(0.02, 0.22, vertDepth);
      vec2 reflUv = clamp(vec2(ndc.x, 1.0 - ndc.y) + reflShift, vec2(0.003), vec2(0.997));
      vec3 reflSrgb = texture(uReflectionMap, reflUv).rgb;
      vec3 reflCol = reflSrgb * reflSrgb;

      // Schlick Fresnel (IOR 1.333)
      float NoV = clamp(dot(N, V), 0.0, 1.0);
      float fresnel = (0.02 + 0.98 * pow(1.0 - NoV, 5.0)) * uReflectStrength;
      float shoreFade = smoothstep(0.0, 0.075, vertDepth);
      vec3 color = mix(refractedCol, reflCol, clamp(fresnel * shoreFade, 0.0, 0.94));

      // Physical sun specular glint on GPGPU wave slopes
      vec3 H = normalize(L + V);
      float NoH = max(dot(N, H), 0.0);
      float sunSpec = pow(NoH, 260.0) * 2.0 + pow(NoH, 42.0) * 0.05;
      color += vec3(1.0, 0.72, 0.30) * sunSpec * smoothstep(0.02, 0.14, optPath);

      fragColor = vec4(acesTone(max(color, vec3(0.0))), smoothstep(0.004, 0.055, vertDepth));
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
      uSunDir: { value: sunDir.clone() },
      uTime: { value: 0.0 },
      uReflectStrength: { value: 0.95 },
      uExposure: { value: 1.06 },
    },
    transparent: true,
    depthTest: true,
    depthWrite: false,
    toneMapped: false,
  });

  const mesh = new THREE.Mesh(geometry, material);
  mesh.renderOrder = 2;
  mesh.frustumCulled = false;
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();

  // 3D Ballistic Micro-Droplet Water Spray
  const MAX_SPRAY = isLowEnd ? 200 : 400;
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
    uniforms: { uPixelRatio: { value: 1.0 } },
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
      precision mediump float;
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
    if (activeSprayCount <= 0) {
      if (sprayPoints.visible) sprayPoints.visible = false;
      return;
    }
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

  // Seed 2 gentle initial ambient ripples on boot and settle cleanly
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

  mesh.update = (rend, scene, camera, dt) => {
    material.uniforms.uTime.value += dt;
    updateSpray(dt);

    if (gpgpu) {
      const stepped = gpgpu.advance(dt);
      if (stepped) {
        material.uniforms.uWaterSim.value = gpgpu.getTexture();
        if (causticsGen && ((causFrame++ & 1) === 0)) {
          const sd = material.uniforms.uSunDir.value;
          causLightVec.set(sd.x * 0.35, Math.max(0.78, sd.y + 0.52), sd.z * 0.35).normalize();
          causticsGen.update(rend, gpgpu.getTexture(), causLightVec);
          material.uniforms.uCausticsMap.value = causticsGen.getTexture();
        }
      }
    }

    // Camera-aware reflection cadence: immediate on orbit, ultra-low cadence when static
    let camMoved = !hasFirstRefl;
    if (!camMoved) {
      const a = camera.matrixWorld.elements, b = prevCamMat.elements;
      for (let i = 0; i < 16; i++) {
        if (Math.abs(a[i] - b[i]) > 1e-5) { camMoved = true; break; }
      }
    }
    const idleStride = isLowEnd ? 180 : 90;
    if (!camMoved && (reflFrame++ % idleStride) !== 0) return;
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
    const prevTarget = rend.getRenderTarget();
    rend.setRenderTarget(reflectTarget);
    rend.clear();
    rend.render(scene, reflectCam);
    rend.setRenderTarget(prevTarget);
    if (skyReflUniform) skyReflUniform.value = 0.0;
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
    dispose: () => { if (gpgpu) gpgpu.dispose(); if (causticsGen) causticsGen.dispose(); reflectTarget.dispose(); geometry.dispose(); material.dispose(); sprayGeo.dispose(); sprayMat.dispose(); },
  };
}

export { createSkyDome, createDesertTerrain, createOasisWater };

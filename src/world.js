import * as THREE from 'three';
import { WATER_LEVEL, SUN_DIRECTION, clamp, smoothstep, REAL_SCANS, REAL_DEM_TEX, getTerrainHeight, getBasinSignedDistance } from './assets.js';
import { GPGPUWater, CausticsGenerator } from './gpgpuWater.js';

function createSkyDome(sunDir) {
  const vertexShader = /* glsl */ `
    out vec3 vWorldDir;
    void main() {
      vec4 worldPos = modelMatrix * vec4(position, 1.0);
      vWorldDir = normalize(position);
      gl_Position = projectionMatrix * viewMatrix * worldPos;
    }
  `;
  const fragmentShader = /* glsl */ `
    precision highp float;
    uniform vec3 uSunDir;
    uniform float uTime;
    in vec3 vWorldDir;
    out vec4 fragColor;

    // Hash without Sine (David Hoskins / gokayfem/glsl-studies) — zero precision banding on mobile GPUs
    float hash21(vec2 p) {
      vec3 a = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
      a += dot(a, a.yzx + 33.33);
      return fract((a.x + a.y) * a.z);
    }
    float noise2D(vec2 p) {
      vec2 i = floor(p), f = fract(p);
      f = f * f * (3.0 - 2.0 * f);
      return mix(
        mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
        mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x),
        f.y
      );
    }
    const mat2 ROT = mat2(0.80, 0.60, -0.60, 0.80);
    float fbm5(vec2 p) {
      float value = 0.0, amp = 0.54;
      for (int i = 0; i < 5; i++) {
        value += amp * noise2D(p);
        p = ROT * p * 2.03 + vec2(13.7, 7.1);
        amp *= 0.50;
      }
      return value;
    }
    // Henyey-Greenstein phase function (gokayfem/glsl-studies volumes/lib/00_common.glsl)
    float phaseHG(float mu, float g) {
      float d = 1.0 + g * g - 2.0 * g * clamp(mu, -1.0, 1.0);
      return (1.0 - g * g) / (12.5663706 * d * sqrt(d));
    }
    vec3 srgbToLinear(vec3 c) { return pow(max(c, vec3(0.0)), vec3(2.2)); }

    void main() {
      vec3 dir = normalize(vWorldDir);
      vec3 sunD = normalize(uSunDir);
      float y = max(0.001, dir.y);
      float mu = dot(dir, sunD);

      // Physical twilight-limb Rayleigh/Ozone golden-hour gradient
      vec3 colHorizon  = srgbToLinear(vec3(0.955, 0.818, 0.715));
      vec3 colRose     = srgbToLinear(vec3(0.848, 0.705, 0.688));
      vec3 colLavender = srgbToLinear(vec3(0.738, 0.642, 0.678));
      vec3 colZenith   = srgbToLinear(vec3(0.565, 0.505, 0.585));

      float elev = clamp(y / 0.28, 0.0, 1.0);
      vec3 skyCol = mix(colHorizon, colRose, smoothstep(0.0, 0.34, elev));
      skyCol = mix(skyCol, colLavender, smoothstep(0.28, 0.72, elev));
      skyCol = mix(skyCol, colZenith, smoothstep(0.66, 1.0, elev));

      // Mie forward-scattering golden solar aureole & twilight limb horizon warmth
      float hgMie = phaseHG(mu, 0.68);
      float horizonBelt = exp(-y * 5.2);
      float leftGlow = smoothstep(0.42, -0.58, dir.x) * horizonBelt;
      skyCol += srgbToLinear(vec3(1.0, 0.86, 0.62)) * (leftGlow * 0.54 + clamp(hgMie * 0.42, 0.0, 0.65) * horizonBelt);

      // Backlit cumulus & high desert cirrus (gokayfem/glsl-studies 01_backlit_cumulus + 02_dune_sea)
      if (dir.y > 0.025 && dir.z < 0.0) {
        vec2 sp = vec2(dir.x / max(-dir.z, 0.20), dir.y / max(-dir.z, 0.20));

        // 1. High sunlit peach-gold desert cirrus streaks across upper-mid sky
        vec2 qCir = dir.xz / (y + 0.09);
        qCir = ROT * qCir * vec2(0.38, 1.65) + vec2(uTime * 0.004, 8.5);
        float cirN = 0.60 * fbm5(qCir * 0.62) + 0.28 * fbm5(qCir * 2.0) + 0.12 * noise2D(qCir * 5.8);
        float cirrusMask = smoothstep(0.46, 0.72, cirN) * smoothstep(0.05, 0.18, y) * smoothstep(0.46, 0.20, y);
        vec3 cirLit = srgbToLinear(vec3(1.00, 0.88, 0.76)) * 1.28;
        vec3 cirShade = srgbToLinear(vec3(0.78, 0.62, 0.70));
        skyCol = mix(skyCol, mix(cirShade, cirLit, 0.62 + 0.38 * clamp(mu * 0.5 + 0.5, 0.0, 1.0)), cirrusMask * 0.62);

        // 2. Sculpted backlit golden-hour cumulus puffs (right-upper & center-left sky)
        vec2 p = vec2(sp.x * 3.6 + uTime * 0.005, sp.y * 12.2);
        vec2 warp = vec2(fbm5(p * 1.05 + vec2(2.3, 1.7)), fbm5(p * 1.05 + vec2(-3.1, 4.2)));
        float n = fbm5(p * 1.42 + warp * 1.25);
        float nFine = fbm5(p * 3.4 - warp * 0.65);
        float billow = n * 0.68 + nFine * 0.32;

        float rightBank = smoothstep(0.04, 0.22, sp.x) * smoothstep(0.62, 0.30, sp.x) * smoothstep(0.11, 0.18, sp.y) * smoothstep(0.35, 0.22, sp.y);
        float midPuff   = smoothstep(-0.34, -0.02, sp.x) * smoothstep(0.24, 0.02, sp.x) * smoothstep(0.14, 0.20, sp.y) * smoothstep(0.32, 0.22, sp.y) * 0.75;
        float env = clamp(rightBank + midPuff, 0.0, 1.0);
        float density = smoothstep(0.34, 0.54, billow + env * 0.42) * env;

        // Beer-Powder + Henyey-Greenstein backlit warm apricot silver lining
        float sunStep = fbm5((p + vec2(-0.26, -0.36)) * 1.50 + warp * 1.35);
        float opticalDepth = max(0.0, (billow - sunStep) * 3.8 + 0.40);
        float beer = exp(-opticalDepth * 1.35);
        float powder = 1.0 - exp(-opticalDepth * 2.6);
        float scatter = mix(beer, beer * powder * 2.2, 0.55) + clamp(phaseHG(mu, 0.64) * 0.42, 0.0, 0.55);
        float lit = clamp(0.22 + scatter * 0.68 + (0.24 - sp.y) * 3.2, 0.0, 1.0);

        vec3 colLit    = srgbToLinear(vec3(1.00, 0.87, 0.72)) * 1.36;
        vec3 colShaded = srgbToLinear(vec3(0.66, 0.50, 0.62));
        vec3 cloudCol  = mix(colShaded, colLit, lit);
        skyCol = mix(skyCol, cloudCol, clamp(density * 0.96, 0.0, 0.94));
      }
      fragColor = vec4(max(skyCol, vec3(0.0)) * 0.94, 1.0);
    }
  `;
  const mesh = new THREE.Mesh(
    new THREE.SphereGeometry(260, 48, 32),
    new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader,
      fragmentShader,
      uniforms: { uSunDir: { value: sunDir.clone() }, uTime: { value: 0.0 } },
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      toneMapped: false,
    })
  );
  mesh.frustumCulled = false;
  mesh.renderOrder = -1000;
  mesh.update = (dt) => { mesh.material.uniforms.uTime.value += dt; };
  return mesh;
}

function createDesertTerrain(sunDir) {
  const geometry = new THREE.PlaneGeometry(230, 185, 128, 104);
  geometry.rotateX(-Math.PI * 0.5);
  geometry.translate(0.0, 0.0, -52.0);

  const pos = geometry.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    pos.setY(i, getTerrainHeight(pos.getX(i), pos.getZ(i)));
  }
  pos.needsUpdate = true;
  geometry.computeVertexNormals();

  const colors = new Float32Array(pos.count * 3);
  const colSubmerged = new THREE.Color('#c8a674');
  const colWetShore  = new THREE.Color('#c09260');
  const colMidSlope  = new THREE.Color('#efc482');
  const colSunCrest  = new THREE.Color('#fbd89c');
  const tmp = new THREE.Color();

  for (let i = 0; i < pos.count; i++) {
    const y = pos.getY(i);
    const wetT = smoothstep(-0.25, 0.06, y);
    const drySmooth = smoothstep(0.04, 0.38, y);
    const crestSmooth = smoothstep(0.5, 9.5, y);
    tmp.copy(colSubmerged).lerp(colWetShore, wetT).lerp(colMidSlope, drySmooth).lerp(colSunCrest, crestSmooth * drySmooth * 0.70);
    colors[i * 3] = tmp.r;
    colors[i * 3 + 1] = tmp.g;
    colors[i * 3 + 2] = tmp.b;
  }
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));

  const material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.88,
    metalness: 0.0,
  });

  const warmTaupeShadow = new THREE.Color('#a67868');
  const hazeColor = new THREE.Color('#eab796');
  material.customProgramCacheKey = () => 'desert-terrain-realdata-v9';
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uSunDir = { value: sunDir.clone() };
    shader.uniforms.uShadowTint = { value: warmTaupeShadow };
    shader.uniforms.uHazeColor = { value: hazeColor };
    shader.uniforms.uSandDiff = { value: REAL_SCANS.sandDiff };
    shader.uniforms.uSandNor = { value: REAL_SCANS.sandNor };
    shader.uniforms.uSandRough = { value: REAL_SCANS.sandRough };
    shader.uniforms.uDuneRippleNor = { value: REAL_SCANS.duneRippleNor };
    shader.uniforms.uRealDem = { value: REAL_DEM_TEX };

    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vTerrainWorldPos;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvTerrainWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;');

    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', /* glsl */ `
        #include <common>
        uniform vec3 uSunDir;
        uniform vec3 uShadowTint;
        uniform vec3 uHazeColor;
        uniform sampler2D uSandDiff;
        uniform sampler2D uSandNor;
        uniform sampler2D uSandRough;
        uniform sampler2D uDuneRippleNor;
        uniform sampler2D uRealDem;
        varying vec3 vTerrainWorldPos;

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
        float gSmax(float a, float b, float k) {
          float h = max(k - abs(a - b), 0.0) / k;
          return max(a, b) + h * h * k * 0.25;
        }
        float gSharpCrest(float x, float z, float cx, float zc, float zw, float h, float lw, float rw) {
          float dx = x - cx;
          float sw = dx < 0.0 ? lw : rw;
          float adx = sqrt(dx * dx + 0.004) - 0.0632;
          float cross = max(0.0, 1.0 - max(0.0, adx) / sw);
          float zEnv = exp(-pow((z - zc) / zw, 2.0));
          return h * cross * zEnv;
        }
        float gDuneHeight(vec2 xz) {
          float x = xz.x, z = xz.y;
          float cPeak  = gSharpCrest(x, z, 3.8 + sin((z + 54.0) * 0.075) * 3.2 - (z + 54.0) * 0.12, -54.0, 28.0, 11.2, 30.0, 11.5);
          float lRidge = gSharpCrest(x, z, -22.5 + sin((z + 38.0) * 0.068) * 3.2 + (z + 38.0) * 0.15, -38.0, 24.0, 10.8, 26.0, 13.5);
          float rMass  = gSharpCrest(x, z, 32.0 + sin((z + 44.0) * 0.055) * 4.8, -44.0, 32.0, 11.2, 34.0, 22.0);
          float rFore  = gSharpCrest(x, z, 22.5 + (z + 28.0) * 0.16, -28.0, 18.0, 7.8, 22.0, 16.0);
          float backSaddle = 2.2 * exp(-pow((z + 24.0) / 11.0, 2.0)) * (0.45 + 0.55 * smoothstep(2.0, 18.0, x));
          float d = gSmax(cPeak, lRidge, 5.2);
          d = gSmax(d, rMass, 2.2);
          return gSmax(d, rFore, 1.8) + backSaddle * 0.32;
        }
      `)
      .replace('#include <color_fragment>', /* glsl */ `
        #include <color_fragment>
        {
          float camD = length(cameraPosition - vTerrainWorldPos);
          float fineFade = 1.0 - smoothstep(10.0, 48.0, camD);
          vec2 uvMed = vTerrainWorldPos.xz * 0.42;
          vec2 uvFineA = vTerrainWorldPos.xz * 1.65;
          vec2 uvFineB = (mat2(0.798, -0.602, 0.602, 0.798) * vTerrainWorldPos.xz) * 2.35 + vec2(3.7, 1.9);
          float tileBlend = smoothstep(0.20, 0.80, sNoise(vTerrainWorldPos.xz * 0.18));
          vec3 fineSand = mix(texture2D(uSandDiff, uvFineA).rgb, texture2D(uSandDiff, uvFineB).rgb, tileBlend);
          vec3 medSand  = texture2D(uSandDiff, uvMed).rgb;
          vec3 scanSand = mix(medSand, fineSand, 0.68 * fineFade + 0.22);
          float sandLuma = dot(scanSand, vec3(0.299, 0.587, 0.114));
          float microGrain = (sHash(floor(vTerrainWorldPos.xz * 58.0)) - 0.5) * 0.072 * (0.35 + 0.65 * fineFade);
          float microTint = mix(0.84, 1.16, clamp((sandLuma - 0.22) * 2.2 + 0.5, 0.0, 1.0)) + microGrain;
          diffuseColor.rgb *= microTint;
        }
      `)
      .replace('#include <roughnessmap_fragment>', /* glsl */ `
        #include <roughnessmap_fragment>
        float scanRough = texture2D(uSandRough, vTerrainWorldPos.xz * 0.16).r;
        roughnessFactor = clamp(roughnessFactor * mix(0.85, 1.08, scanRough), 0.16, 0.96);
        float wetGloss = pow(1.0 - smoothstep(-0.06, 0.52, vTerrainWorldPos.y), 1.45);
        roughnessFactor = mix(roughnessFactor, 0.14, wetGloss * 0.88);
      `)
      .replace('#include <normal_fragment_maps>', /* glsl */ `
        #include <normal_fragment_maps>
        {
          float duneZone = smoothstep(-11.0, -22.0, vTerrainWorldPos.z) * smoothstep(0.6, 2.2, vTerrainWorldPos.y);
          if (duneZone > 0.01) {
            float eps = 0.14;
            float hL = gDuneHeight(vTerrainWorldPos.xz - vec2(eps, 0.0));
            float hR = gDuneHeight(vTerrainWorldPos.xz + vec2(eps, 0.0));
            float hD = gDuneHeight(vTerrainWorldPos.xz - vec2(0.0, eps));
            float hU = gDuneHeight(vTerrainWorldPos.xz + vec2(0.0, eps));
            vec3 analyticalW = normalize(vec3(hL - hR, 2.0 * eps, hD - hU));
            vec3 analyticalV = normalize((viewMatrix * vec4(analyticalW, 0.0)).xyz);
            normal = normalize(mix(normal, analyticalV, duneZone * 0.92));
          }
          float camDist = length(cameraPosition - vTerrainWorldPos);
          float nearFade = 1.0 - smoothstep(16.0, 95.0, camDist);
          vec2 demUV = clamp(vec2((vTerrainWorldPos.x + 60.0) / 120.0, (-vTerrainWorldPos.z - 12.0) / 76.0), 0.01, 0.99);
          float demEps = 1.0 / 64.0;
          float dL = texture2D(uRealDem, demUV - vec2(demEps, 0.0)).r;
          float dR = texture2D(uRealDem, demUV + vec2(demEps, 0.0)).r;
          float dD = texture2D(uRealDem, demUV - vec2(0.0, demEps)).r;
          float dU = texture2D(uRealDem, demUV + vec2(0.0, demEps)).r;
          float farDemMask = smoothstep(-14.0, -30.0, vTerrainWorldPos.z);
          vec2 demSlope = vec2(dL - dR, dD - dU) * 0.22 * farDemMask;

          vec2 sUvA = vTerrainWorldPos.xz * 1.55;
          vec2 sUvB = (mat2(0.798, -0.602, 0.602, 0.798) * vTerrainWorldPos.xz) * 2.25 + vec2(2.1, 4.3);
          float sMix = smoothstep(0.22, 0.78, sNoise(vTerrainWorldPos.xz * 0.16));
          vec3 sandN = mix(texture2D(uSandNor, sUvA).xyz, texture2D(uSandNor, sUvB).xyz, sMix) * 2.0 - 1.0;
          float grainFade = 1.0 - smoothstep(6.0, 38.0, camDist);
          float gMicroX = (sNoise(vTerrainWorldPos.xz * 26.0) - 0.5) * 0.09 * grainFade;
          float gMicroZ = (sNoise(vTerrainWorldPos.xz * 26.0 + vec2(17.3, 9.1)) - 0.5) * 0.09 * grainFade;
          float wWarp = sNoise(vTerrainWorldPos.xz * 0.18) * 2.6;
          // Real Poly Haven sand_01 micro-grain + aerial_sand organic aeolian ripples (footprint-filtered, no washboard stripes)
          float pxFoot = max(length(dFdx(vTerrainWorldPos.xz)), length(dFdy(vTerrainWorldPos.xz)));
          float closeRipFade = (1.0 - smoothstep(0.04, 0.22, pxFoot)) * (1.0 - smoothstep(12.0, 54.0, camDist));
          float rPhase = 10.5 * (vTerrainWorldPos.z + 0.34 * vTerrainWorldPos.x) + 2.4 * sin(vTerrainWorldPos.x * 0.85 + vTerrainWorldPos.z * 0.32) + wWarp * 1.8;
          float fineRip = sin(rPhase) * 0.024 * closeRipFade * (0.45 + 0.55 * sNoise(vTerrainWorldPos.xz * 0.14));
          vec2 dUvA = vTerrainWorldPos.xz * 0.34;
          vec2 dUvB = (mat2(0.866, -0.500, 0.500, 0.866) * vTerrainWorldPos.xz) * 0.26 + vec2(5.2, 1.4);
          vec3 duneRipN = mix(texture2D(uDuneRippleNor, dUvA).xyz, texture2D(uDuneRippleNor, dUvB).xyz, sMix) * 2.0 - 1.0;
          float duneRipMask = smoothstep(-4.0, -12.0, vTerrainWorldPos.z) * smoothstep(0.08, 0.75, vTerrainWorldPos.y) * (1.0 - smoothstep(32.0, 88.0, camDist));
          vec2 totalPert = demSlope * 0.58 + duneRipN.xy * 0.105 * duneRipMask + vec2(fineRip * 0.32 + gMicroX * 1.25, fineRip + gMicroZ * 1.25) + sandN.xy * 0.26 * (0.35 + 0.65 * grainFade);

          vec3 viewPerturb = (viewMatrix * vec4(totalPert.x, 0.0, totalPert.y, 0.0)).xyz;
          normal = normalize(normal + viewPerturb);
        }
      `)
      .replace('#include <lights_fragment_end>', /* glsl */ `
        #include <lights_fragment_end>
        {
          vec3 viewSun = normalize((viewMatrix * vec4(uSunDir, 0.0)).xyz);
          float ndl = dot(normal, viewSun);
          float slipMask = 1.0 - smoothstep(0.14, 0.29, ndl);
          float duneMask = smoothstep(0.35, 1.8, vTerrainWorldPos.y) * smoothstep(-10.5, -19.0, vTerrainWorldPos.z);
          float totalDuneShadow = clamp(slipMask * duneMask, 0.0, 1.0);

          float shadowGrad = clamp(ndl * 1.9 + 0.50, 0.0, 1.0);
          // Warm dusty rose-taupe dune slip-face shadows matching golden-hour sky bounce
          vec3 duneShadowCol = diffuseColor.rgb * mix(vec3(0.34, 0.23, 0.25), vec3(0.52, 0.37, 0.36), shadowGrad);
          reflectedLight.directDiffuse *= mix(1.0, 0.08, totalDuneShadow);
          reflectedLight.indirectDiffuse = mix(reflectedLight.indirectDiffuse, duneShadowCol, totalDuneShadow * 0.86);

          float crestSun = smoothstep(0.35, 0.82, ndl) * duneMask;
          reflectedLight.directDiffuse += diffuseColor.rgb * vec3(0.20, 0.14, 0.06) * crestSun;

          float fgSunBeach = smoothstep(6.0, 12.5, vTerrainWorldPos.z) * smoothstep(0.04, 0.30, vTerrainWorldPos.y);
          reflectedLight.directDiffuse *= (1.0 + fgSunBeach * 0.18);

          float glintNoise = sHash(floor(vTerrainWorldPos.xz * 32.0));
          float sparkle = step(0.990, glintNoise) * smoothstep(0.25, 0.7, ndl) * (1.0 - smoothstep(10.0, 52.0, length(cameraPosition - vTerrainWorldPos)));
          reflectedLight.directSpecular += vec3(1.0, 0.88, 0.65) * sparkle * 0.42;

          float shoreNoise = sNoise(vTerrainWorldPos.xz * 0.90) * 0.04;
          float pondProx = 0.22 + 0.78 * smoothstep(-6.0, 1.0, vTerrainWorldPos.z);
          float wetY = vTerrainWorldPos.y - shoreNoise;
          float dampBand = pow(1.0 - smoothstep(-0.02, 0.24, wetY), 1.35) * smoothstep(-0.40, -0.02, vTerrainWorldPos.y) * pondProx;
          vec3 vDir = normalize(cameraPosition - vTerrainWorldPos);
          float wetFresnel = 0.10 + 0.55 * pow(1.0 - clamp(dot(vec3(0.0, 1.0, 0.0), vDir), 0.0, 1.0), 2.8);
          // Warm glossy damp-amber sand collar instead of chalky grey-beige
          reflectedLight.directDiffuse *= (1.0 - dampBand * 0.34);
          reflectedLight.indirectDiffuse = mix(
            reflectedLight.indirectDiffuse * (1.0 - dampBand * 0.18),
            vec3(0.44, 0.30, 0.20),
            dampBand * (0.22 + wetFresnel * 0.28)
          );

          float dryBeachSun = smoothstep(0.06, 0.20, wetY) * smoothstep(5.0, 9.8, vTerrainWorldPos.z);
          reflectedLight.directDiffuse += diffuseColor.rgb * vec3(0.26, 0.16, 0.05) * dryBeachSun;
          reflectedLight.indirectDiffuse += diffuseColor.rgb * vec3(0.12, 0.08, 0.03) * dryBeachSun;

          float fgMask = smoothstep(9.2, 11.2, vTerrainWorldPos.z) * (1.0 - smoothstep(17.8, 19.8, vTerrainWorldPos.z));
          float rightBeach = smoothstep(6.4, 10.5, vTerrainWorldPos.x) * smoothstep(-1.0, 4.5, vTerrainWorldPos.z) * (1.0 - smoothstep(9.5, 13.0, vTerrainWorldPos.z));
          float n1 = sNoise(vec2(vTerrainWorldPos.x * 0.38 + vTerrainWorldPos.z * 0.22, vTerrainWorldPos.z * 0.52 - vTerrainWorldPos.x * 0.18));
          float n2 = sNoise(vec2(vTerrainWorldPos.x * 0.95, vTerrainWorldPos.z * 1.15) + vec2(4.1, 2.7));
          float frondStreak = 0.5 + 0.5 * sin(vTerrainWorldPos.x * 2.4 - vTerrainWorldPos.z * 1.65 + n1 * 2.8);
          float bankEncroach = smoothstep(0.15, 3.8, abs(vTerrainWorldPos.x)) * 0.72 + 0.46 * smoothstep(12.6, 15.6, vTerrainWorldPos.z);
          float fgShadow = smoothstep(0.32, 0.66, (n1 * 0.40 + n2 * 0.22 + frondStreak * 0.38)) * bankEncroach * (fgMask * 0.84 + rightBeach * 0.42);
          reflectedLight.directDiffuse *= (1.0 - fgShadow * 0.34);
          reflectedLight.indirectDiffuse *= (1.0 - fgShadow * 0.30);

          float bankUnder = smoothstep(5.4, 7.6, abs(vTerrainWorldPos.x)) * smoothstep(-10.5, -5.0, vTerrainWorldPos.z) * (1.0 - smoothstep(7.5, 11.0, vTerrainWorldPos.z));
          float bushContact = bankUnder * (0.62 + 0.38 * sNoise(vTerrainWorldPos.xz * 1.4));
          reflectedLight.directDiffuse *= (1.0 - bushContact * 0.72);
          reflectedLight.indirectDiffuse *= (1.0 - bushContact * 0.48);
          reflectedLight.directDiffuse += vec3(0.14, 0.09, 0.04) * (fgMask + rightBeach * 0.7) * (1.0 - fgShadow);
        }
      `)
      .replace('#include <fog_fragment>', /* glsl */ `
        #include <fog_fragment>
        float dist = length(cameraPosition - vTerrainWorldPos);
        float aerial = smoothstep(34.0, 155.0, dist) * 0.24;
        gl_FragColor.rgb = mix(gl_FragColor.rgb, uHazeColor, aerial);
      `);
  };

  const mesh = new THREE.Mesh(geometry, material);
  mesh.receiveShadow = true;
  mesh.castShadow = false;
  return mesh;
}

function createOasisWater(sunDir, renderer) {
  const WATER_W = 26.0, WATER_H = 22.0, WATER_CZ = 2.0;
  const geometry = new THREE.PlaneGeometry(WATER_W, WATER_H, 72, 72);
  geometry.rotateX(-Math.PI * 0.5);
  geometry.translate(0.0, WATER_LEVEL, WATER_CZ);

  const pos = geometry.attributes.position;
  const depths = new Float32Array(pos.count);
  for (let i = 0; i < pos.count; i++) {
    depths[i] = Math.max(0.0, WATER_LEVEL - getTerrainHeight(pos.getX(i), pos.getZ(i)));
  }
  geometry.setAttribute('aDepth', new THREE.BufferAttribute(depths, 1));

  const gpgpu = renderer ? new GPGPUWater(renderer, 128) : null;
  const causticsGen = renderer ? new CausticsGenerator(new THREE.PlaneGeometry(2, 2, 128, 128), 512) : null;

  const reflectTarget = new THREE.WebGLRenderTarget(384, 216, {
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    type: THREE.HalfFloatType,
  });
  const reflectCam = new THREE.PerspectiveCamera();

  const vertexShader = /* glsl */ `
    in float aDepth;
    uniform sampler2D uWaterSim;
    uniform float uTime;
    out vec3 vWorldPos;
    out vec4 vClipPos;
    out float vDepth;
    out vec2 vSimUv;
    void main() {
      vDepth = aDepth;
      vSimUv = uv;
      vec3 p = position;
      float waveMask = smoothstep(0.0, 0.30, aDepth);
      vec4 sim = texture(uWaterSim, uv);
      float amb = sin(p.x * 0.9 + uTime * 0.95) * 0.004 + cos(p.z * 1.2 - uTime * 0.8) * 0.004;
      // Physical vertex deformation driven directly by GPGPU ping-pong wave height (sim.r)
      p.y += (sim.r * 0.14 + amb) * waveMask;
      vec4 worldPos = modelMatrix * vec4(p, 1.0);
      vWorldPos = worldPos.xyz;
      vClipPos = projectionMatrix * viewMatrix * worldPos;
      gl_Position = vClipPos;
    }
  `;

  const fragmentShader = /* glsl */ `
    precision highp float;
    uniform sampler2D uWaterSim;
    uniform sampler2D uCausticsMap;
    uniform sampler2D uReflectionMap;
    uniform sampler2D uSandDiff;
    uniform sampler2D uDuneRippleNor;
    uniform vec3 uSunDir;
    uniform float uTime;
    uniform float uReflectStrength;
    uniform vec4 uRipples[5];   // (wx, wz, startTime, amp)
    uniform vec4 uWakes[6];     // (wx, wz, dirX, dirZ)
    uniform vec2 uWakeMeta[6];  // (startTime, speed)

    in vec3 vWorldPos;
    in vec4 vClipPos;
    in float vDepth;
    in vec2 vSimUv;
    out vec4 fragColor;

    float hash(vec2 p) { vec3 a = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973)); a += dot(a, a.yzx + 33.33); return fract((a.x + a.y) * a.z); }
    float noise(vec2 p) {
      vec2 i = floor(p), f = fract(p);
      vec2 u = f * f * (3.0 - 2.0 * f);
      return mix(
        mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
        mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
        u.y
      );
    }

    vec3 getAmbientNormal(vec2 p, float t) {
      float eps = 0.065;
      vec2 uv1 = vec2(p.x * 0.85 + p.y * 0.35, p.y * 2.10 - p.x * 0.25) + vec2(t * 0.11, t * 0.06);
      vec2 uv2 = vec2(p.x * 1.55 - p.y * 0.55, p.y * 3.80 + p.x * 0.40) - vec2(t * 0.14, -t * 0.08);
      float h0 = noise(uv1) * 0.58 + noise(uv2) * 0.42;
      float hx = noise(uv1 + vec2(eps, 0.0)) * 0.58 + noise(uv2 + vec2(eps, 0.0)) * 0.42;
      float hz = noise(uv1 + vec2(0.0, eps * 1.8)) * 0.58 + noise(uv2 + vec2(0.0, eps * 1.8)) * 0.42;
      float s = 0.075;
      return vec3((h0 - hx) * s / eps, 1.0, (h0 - hz) * s / eps);
    }

    // Cloned from gokayfem/glsl-studies liquids/lib/02_expanding_capillary_wave_packet.glsl
    // Fast mobile-safe Fourier gravity-capillary wave packet dispersion with tight envelope early-out
    vec2 evalCapillaryPacket(vec2 xz, vec4 rip, float foot) {
      float age = uTime - rip.z;
      if (rip.w <= 0.001 || age <= 0.005 || age > 6.0) return vec2(0.0);
      vec2 q = xz - rip.xy;
      float r = length(q);
      float envCenter = 1.45 * age;
      float spread = 0.34 + 0.26 * age;
      float dEnv = abs(r - envCenter);
      if (dEnv > spread * 2.5) return vec2(0.0);
      float env = exp(-pow(dEnv / spread, 2.0));
      float sumSlope = 0.0;
      for (int i = 0; i < 5; i++) {
        float k = 6.5 + 2.1 * float(i);
        float omega = sqrt(2.3 * k + 0.011 * k * k * k);
        float phase = k * r - omega * age;
        float weight = exp(-pow((k - 10.7) / 3.6, 2.0));
        float aa = exp(-0.18 * pow(k * foot, 2.0));
        sumSlope += weight * (-k * sin(phase)) * aa;
      }
      float life = smoothstep(0.0, 0.12, age) * exp(-age * 0.44);
      float dHdr = sumSlope * (0.012 / sqrt(max(r, 0.30))) * smoothstep(0.03, 0.24, r) * env * life * rip.w;
      return dHdr * (q / max(r, 0.001));
    }

    // Cloned from gokayfem/glsl-studies liquids/lib/07_kelvin_ship_wake_behind_a_moving_point.glsl
    // Analytic 19.47-degree Kelvin V-wake with direct analytic gradient (zero finite-difference overhead!)
    vec2 evalKelvinWakeSlope(vec2 xz, float foot) {
      vec2 totalSlope = vec2(0.0);
      for (int i = 0; i < 6; i++) {
        vec2 meta = uWakeMeta[i];
        float age = uTime - meta.x;
        if (meta.y <= 0.001 || age <= 0.0 || age > 4.0) continue;
        vec4 wk = uWakes[i];
        vec2 rel = xz - wk.xy;
        vec2 fwd = normalize(wk.zw + vec2(1e-5, 0.0));
        vec2 lat = vec2(-fwd.y, fwd.x);
        float qy = dot(rel, fwd);
        float qx = dot(rel, lat);
        float aft = -qy + age * 0.48;
        if (aft <= 0.04 || aft > 4.2) continue;
        float aq = abs(qx);
        float ratio = aq / aft;
        if (ratio >= 0.38) continue;

        float root = sqrt(max(0.0, 1.0 - 8.0 * ratio * ratio));
        float k1 = 2.0 * ratio / (1.0 + root);
        float k2 = min(3.8, (1.0 + root) / max(0.014, 4.0 * ratio));
        float scale = 5.6;
        float s1 = scale * sqrt(1.0 + k1 * k1);
        float s2 = scale * sqrt(1.0 + k2 * k2);
        float pa = s1 * (aft - aq * k1);
        float pb = s2 * (aft - aq * k2);
        float filterB = exp(-0.14 * pow(scale * foot * (1.0 + k2 * k2), 2.0));
        float fan = smoothstep(0.05, 0.36, aft) * (1.0 - smoothstep(0.30, 0.375, ratio)) / (1.0 + 0.45 * aft);
        float life = smoothstep(0.0, 0.08, age) * exp(-age * 0.85) * meta.y;
        float divEnv = smoothstep(0.08, 0.30, ratio) * filterB;

        // Direct analytic phase derivatives in local (lat, fwd) wake frame
        float sx = qx >= 0.0 ? 1.0 : -1.0;
        float cA = 0.018 * cos(pa) * s1;
        float cB = 0.013 * cos(pb) * s2 * divEnv;
        float dH_dLat = fan * life * (-sx * (cA * k1 + cB * k2));
        float dH_dFwd = fan * life * (-(cA + cB));
        totalSlope += lat * dH_dLat + fwd * dH_dFwd;
      }
      return totalSlope;
    }

    void main() {
      float depth = max(vDepth, 0.0);
      if (depth <= 0.002) discard;

      // Pixel footprint for aliasing-free capillary & Kelvin wave evaluation
      float foot = max(length(dFdx(vWorldPos.xz)), length(dFdy(vWorldPos.xz)));
      vec3 ambN = getAmbientNormal(vWorldPos.xz, uTime);

      // Cloned glsl-studies analytic capillary ripple packets (02_expanding_capillary_wave_packet)
      vec2 capSlope = vec2(0.0);
      for (int i = 0; i < 5; i++) {
        capSlope += evalCapillaryPacket(vWorldPos.xz, uRipples[i], foot);
      }
      // Cloned glsl-studies analytic 19.47-deg Kelvin V-wake (07_kelvin_ship_wake)
      vec2 wakeSlope = evalKelvinWakeSlope(vWorldPos.xz, foot);
      vec2 simN = clamp(capSlope * 1.35 + wakeSlope * 1.55, vec2(-0.42), vec2(0.42));
      vec3 N = normalize(vec3(ambN.x * 1.05 - simN.x, 1.0, ambN.z * 1.05 - simN.y));
      vec3 V = normalize(cameraPosition - vWorldPos);
      vec3 L = normalize(uSunDir);

      // Physical Snell refraction ray-to-bed (gokayfem/glsl-studies 14_rain_rings_on_a_pond)
      vec3 refrView = refract(-V, N, 1.0 / 1.333);
      float viewPath = depth / max(0.32, abs(refrView.y));
      vec2 refrXZ = vWorldPos.xz + refrView.xz * min(viewPath, 1.8) * 0.48;
      vec3 scanBed = texture(uSandDiff, refrXZ * 0.45).rgb;
      float bedRip = (texture(uDuneRippleNor, refrXZ * 0.22).x - 0.5) * 0.12;
      vec3 wetSandTone = mix(vec3(0.70, 0.58, 0.42), vec3(0.88, 0.77, 0.58), smoothstep(0.02, 0.38, depth));
      vec3 submergedSand = mix(wetSandTone, scanBed * vec3(1.06, 0.96, 0.78), 0.24) + vec3(bedRip * 0.14);

      // Exact Water-Sim CausticsGenerator with photographic golden-white tint & subtle optical fringe (no neon rainbow or edge bleed)
      vec3 causLight = normalize(vec3(L.x * 0.35, max(0.78, L.y + 0.52), L.z * 0.35));
      vec3 refrLight = refract(-causLight, vec3(0.0, 1.0, 0.0), 1.0 / 1.333);
      vec2 poolXZ = vec2(vSimUv.x * 2.0 - 1.0, 1.0 - vSimUv.y * 2.0);
      vec2 causticsUv = clamp((poolXZ - refrLight.xz / refrLight.y) * 0.5 + 0.5, vec2(0.02), vec2(0.98));
      float shift = 0.0008;
      float cR = texture(uCausticsMap, causticsUv + shift).r;
      float cG = texture(uCausticsMap, causticsUv).r;
      float cB = texture(uCausticsMap, causticsUv - shift).r;
      vec3 rawCaus = max(vec3(0.0), vec3(cR, cG, cB) - 0.205);
      vec3 causticColor = min(vec3(0.75), rawCaus * 0.72) * vec3(1.0, 0.94, 0.80);
      float simInner = smoothstep(0.06, 0.14, min(min(vSimUv.x, 1.0 - vSimUv.x), min(vSimUv.y, 1.0 - vSimUv.y)));
      causticColor *= clamp(1.0 - depth * 0.24, 0.0, 1.0) * smoothstep(0.10, 0.32, depth) * simInner;
      submergedSand += causticColor;

      // Deep oasis lagoon with lifted luminous turquoise-teal color matching golden-hour scene
      float backLeftBay = smoothstep(3.2, -7.8, vWorldPos.x) * smoothstep(5.5, -5.2, vWorldPos.z);
      float farBankShade = smoothstep(0.5, -6.5, vWorldPos.z);
      float optDepth = min(viewPath, depth * 2.2) * (0.86 + backLeftBay * 0.62 + farBankShade * 0.32);
      vec3 transmittance = exp(-optDepth * vec3(1.52, 0.38, 0.34));
      vec3 shallowAqua = vec3(0.34, 0.82, 0.78);
      vec3 deepTeal = vec3(0.07, 0.44, 0.50);
      vec3 scatterCol = mix(shallowAqua, deepTeal, clamp(depth * 0.32 + backLeftBay * 0.58 + farBankShade * 0.36, 0.0, 1.0));
      vec3 waterBody = submergedSand * vec3(0.86, 0.88, 0.84) * transmittance + scatterCol * (1.0 - transmittance);

      vec2 ndc = (vClipPos.xy / vClipPos.w) * 0.5 + 0.5;
      vec2 baseUV = vec2(ndc.x, 1.0 - ndc.y) + vec2(N.x * 0.036, N.z * 0.062);
      vec3 reflCol =
        texture(uReflectionMap, clamp(baseUV + vec2(-0.0018, 0.0), 0.004, 0.996)).rgb * 0.20 +
        texture(uReflectionMap, clamp(baseUV,                      0.004, 0.996)).rgb * 0.60 +
        texture(uReflectionMap, clamp(baseUV + vec2( 0.0018, 0.0), 0.004, 0.996)).rgb * 0.20;

      vec3 peachSkyRefl = vec3(0.86, 0.74, 0.72);
      float centerBack = exp(-(vWorldPos.x * vWorldPos.x / 34.0 + (vWorldPos.z + 1.2) * (vWorldPos.z + 1.2) / 28.0));
      reflCol = mix(reflCol, max(reflCol, peachSkyRefl * 0.88), centerBack * 0.48);

      float NoV = clamp(dot(N, V), 0.0, 1.0);
      // Physical dielectric water Fresnel (F0 = 0.02, Schlick + grazing sheen)
      float fresnel = (0.035 + 0.78 * pow(1.0 - NoV, 4.2)) * uReflectStrength;
      float edgeClarity = smoothstep(0.06, 0.45, depth);
      vec3 color = mix(waterBody, reflCol, clamp(fresnel * edgeClarity, 0.08, 0.72));
      color += vec3(0.28, 0.20, 0.18) * centerBack * 0.42;

      vec3 H = normalize(L + V);
      float spec = pow(max(dot(N, H), 0.0), 132.0);
      color += vec3(1.0, 0.88, 0.70) * spec * 0.78;

      // Crisp golden sun-glint along tilted wake wave ridges
      float simSlope = length(simN);
      color += vec3(1.0, 0.92, 0.78) * smoothstep(0.18, 0.36, simSlope) * smoothstep(0.06, 0.22, depth) * 0.16;

      // Delicate wavy translucent lapping ripple on sunlit foreground & right sandy cove
      float frontRightMask = clamp(smoothstep(2.8, 7.6, vWorldPos.z) * 0.85 + smoothstep(4.5, 8.8, vWorldPos.x) * 0.75, 0.0, 1.0);
      float smoothWave = sin(vWorldPos.x * 1.15 + vWorldPos.z * 0.55 + uTime * 0.35) * 0.016
                       + (noise(vWorldPos.xz * 1.9 + vec2(uTime * 0.06, -uTime * 0.04)) - 0.5) * 0.024;
      float waveDepth = depth + smoothWave;
      // Physical swash meniscus lip with analytic fwidth anti-aliasing (gokayfem/glsl-studies 08_shoreline_swash)
      float swashLip = exp(-abs(waveDepth - 0.022) / 0.015) * smoothstep(0.003, 0.014, waveDepth);
      float meniscusShimmer = 0.78 + 0.22 * noise(vWorldPos.xz * 18.0 - vec2(uTime * 0.18, uTime * 0.12));
      float lipMask = swashLip * frontRightMask * meniscusShimmer;
      color = mix(color, vec3(0.86, 0.95, 0.94), lipMask * 0.62);
      color += vec3(0.24, 0.29, 0.29) * lipMask * 0.48;

      // Soft warm contact transition along vegetated shores
      float bankContact = (1.0 - smoothstep(0.02, 0.32, depth)) * (1.0 - frontRightMask * 0.85);
      color *= (1.0 - bankContact * 0.26);

      float organicDepth = max(0.0, waveDepth);
      float edgeAA = max(0.014, fwidth(organicDepth) * 1.5);
      float alpha = smoothstep(0.0, edgeAA + 0.012, organicDepth);
      vec3 linearWater = pow(max(color, vec3(0.0)), vec3(2.2)) * 1.14;
      fragColor = vec4(linearWater, alpha);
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
      uSandDiff: { value: REAL_SCANS.sandDiff },
      uDuneRippleNor: { value: REAL_SCANS.duneRippleNor },
      uSunDir: { value: sunDir.clone() },
      uTime: { value: 0.0 },
      uReflectStrength: { value: 0.96 },
      uRipples: { value: Array.from({ length: 5 }, () => new THREE.Vector4(0, 0, -99, 0)) },
      uWakes: { value: Array.from({ length: 6 }, () => new THREE.Vector4(0, 0, 1, 0)) },
      uWakeMeta: { value: Array.from({ length: 6 }, () => new THREE.Vector2(-99, 0)) },
    },
    transparent: true,
    depthWrite: false,
  });

  const mesh = new THREE.Mesh(geometry, material);
  mesh.renderOrder = 2;

  // 3D Ballistic Micro-Droplet Water Spray
  const MAX_SPRAY = 900;
  const sprayPos = new Float32Array(MAX_SPRAY * 3);
  const sprayVel = new Float32Array(MAX_SPRAY * 3);
  const sprayLife = new Float32Array(MAX_SPRAY);
  const sprayMaxLife = new Float32Array(MAX_SPRAY);
  const spraySize = new Float32Array(MAX_SPRAY);
  for (let i = 0; i < MAX_SPRAY; i++) { sprayPos[i * 3 + 1] = -99.0; sprayLife[i] = 0.0; sprayMaxLife[i] = 1.0; spraySize[i] = 0.0; }
  let sprayCursor = 0;

  const sprayGeo = new THREE.BufferGeometry();
  sprayGeo.setAttribute('position', new THREE.BufferAttribute(sprayPos, 3));
  sprayGeo.setAttribute('aLife', new THREE.BufferAttribute(sprayLife, 1));
  sprayGeo.setAttribute('aSize', new THREE.BufferAttribute(spraySize, 1));
  const sprayMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: { uPixelRatio: { value: Math.min(window.devicePixelRatio || 1, 1.2) } },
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
  mesh.add(sprayPoints);

  function worldToSimUv(wx, wz) {
    // PlaneGeometry rotated -PI/2 around X maps u: [0..1] across x [-W/2..+W/2], v: [1..0] across z [CZ-H/2..CZ+H/2]
    const u = (wx / WATER_W) + 0.5;
    const v = 0.5 - ((wz - WATER_CZ) / WATER_H);
    return [clamp(u, 0.04, 0.96), clamp(v, 0.04, 0.96)];
  }

  let ripIdx = 0;
  let wakeIdx = 0;

  function addDropWorld(wx, wz, radius = 0.022, strength = -0.14) {
    const tNow = material.uniforms.uTime.value;
    const amp = clamp(Math.abs(strength) * 7.2, 0.35, 1.35);
    material.uniforms.uRipples.value[ripIdx].set(wx, wz, tNow, amp);
    ripIdx = (ripIdx + 1) % 5;
    if (!gpgpu) return;
    const [u, v] = worldToSimUv(wx, wz);
    gpgpu.addDrop(u, v, radius, strength * 0.72);
  }

  function addWakeWorld(x0, z0, x1, z1, strength = -0.055) {
    const tNow = material.uniforms.uTime.value;
    const dx = x1 - x0, dz = z1 - z0;
    const dist = Math.hypot(dx, dz);
    if (dist > 0.03) {
      const dirX = dx / dist, dirZ = dz / dist;
      const spd = clamp(dist * 1.45, 0.45, 1.25);
      material.uniforms.uWakes.value[wakeIdx].set(x1, z1, dirX, dirZ);
      material.uniforms.uWakeMeta.value[wakeIdx].set(tNow, spd);
      wakeIdx = (wakeIdx + 1) % 6;
    }
    if (!gpgpu) return;
    const steps = Math.max(1, Math.min(6, Math.ceil(dist / 0.22)));
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const [u, v] = worldToSimUv(x0 + dx * t, z0 + dz * t);
      gpgpu.addDrop(u, v, 0.015, strength * 0.65);
    }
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
      sprayLife[idx] = 1.0;
      spraySize[idx] = (0.75 + Math.random() * 1.35) * (0.75 + energy * 0.30);
    }
  }

  function updateSpray(dt) {
    const step = Math.min(dt, 0.05);
    let anyActive = false;
    for (let i = 0; i < MAX_SPRAY; i++) {
      if (sprayLife[i] <= 0.0) continue;
      anyActive = true;
      sprayLife[i] = Math.max(0.0, sprayLife[i] - step / sprayMaxLife[i]);
      sprayVel[i * 3]     *= (1.0 - step * 0.65);
      sprayVel[i * 3 + 1] -= 6.4 * step;
      sprayVel[i * 3 + 2] *= (1.0 - step * 0.65);
      sprayPos[i * 3]     += sprayVel[i * 3] * step;
      sprayPos[i * 3 + 1] += sprayVel[i * 3 + 1] * step;
      sprayPos[i * 3 + 2] += sprayVel[i * 3 + 2] * step;
      if (sprayPos[i * 3 + 1] < WATER_LEVEL - 0.02) {
        sprayLife[i] = 0.0;
        sprayPos[i * 3 + 1] = -99.0;
      }
    }
    if (anyActive) {
      sprayGeo.attributes.position.needsUpdate = true;
      sprayGeo.attributes.aLife.needsUpdate = true;
      sprayGeo.attributes.aSize.needsUpdate = true;
    }
  }

  // Seed 2 gentle initial ambient ripples on boot
  const causLightVec = new THREE.Vector3();
  if (gpgpu) {
    addDropWorld(-1.8, 1.2, 0.022, -0.020);
    addDropWorld(2.2, 3.0, 0.020, -0.016);
    for (let s = 0; s < 6; s++) gpgpu.step();
    gpgpu.updateNormals();
    if (causticsGen) {
      causLightVec.set(sunDir.x * 0.35, Math.max(0.78, sunDir.y + 0.52), sunDir.z * 0.35).normalize();
      causticsGen.update(renderer, gpgpu.getTexture(), causLightVec);
    }
  }

  const lookDir = new THREE.Vector3();
  const targetPt = new THREE.Vector3();
  let reflFrame = 0;
  let reflectExclude = null;

  mesh.update = (rend, scene, camera, dt) => {
    material.uniforms.uTime.value += dt;
    updateSpray(dt);

    // Advance GPGPU ping-pong wave equation + normals + exact Water-Sim caustics
    if (gpgpu) {
      gpgpu.step();
      gpgpu.updateNormals();
      material.uniforms.uWaterSim.value = gpgpu.getTexture();
      if (causticsGen) {
        const sd = material.uniforms.uSunDir.value;
        causLightVec.set(sd.x * 0.35, Math.max(0.78, sd.y + 0.52), sd.z * 0.35).normalize();
        causticsGen.update(rend, gpgpu.getTexture(), causLightVec);
        material.uniforms.uCausticsMap.value = causticsGen.getTexture();
      }
    }

    if ((reflFrame++ & 1) !== 0) return;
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
    const prevTarget = rend.getRenderTarget();
    rend.setRenderTarget(reflectTarget);
    rend.clear();
    rend.render(scene, reflectCam);
    rend.setRenderTarget(prevTarget);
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
    dispose: () => { if (gpgpu) gpgpu.dispose(); if (causticsGen) causticsGen.dispose(); reflectTarget.dispose(); },
  };
}

export { createSkyDome, createDesertTerrain, createOasisWater };

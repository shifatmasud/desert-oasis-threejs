import * as THREE from 'three';
import { WATER_LEVEL, SUN_DIRECTION, clamp, smoothstep, REAL_SCANS, REAL_DEM_TEX, getTerrainHeight, getBasinSignedDistance } from './assets.js';
import { GPGPUWater, CausticsGenerator } from './gpgpuWater.js';

function createSkyDome(sunDir, isPhone = false) {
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
    uniform float uFastRefl;
    uniform float uCloudSteps;
    uniform float uLightSteps;
    in vec3 vWorldDir;
    out vec4 fragColor;

    // 3D Hash without Sine (David Hoskins) — banding-free across 360° spherical shell
    float hash31(vec3 p) {
      p = fract(p * 0.1031);
      p += dot(p, p.yzx + 33.33);
      return fract((p.x + p.y) * p.z);
    }
    float noise3D(vec3 p) {
      vec3 i = floor(p), f = fract(p);
      f = f * f * (3.0 - 2.0 * f);
      float n000 = hash31(i + vec3(0,0,0));
      float n100 = hash31(i + vec3(1,0,0));
      float n010 = hash31(i + vec3(0,1,0));
      float n110 = hash31(i + vec3(1,1,0));
      float n001 = hash31(i + vec3(0,0,1));
      float n101 = hash31(i + vec3(1,0,1));
      float n011 = hash31(i + vec3(0,1,1));
      float n111 = hash31(i + vec3(1,1,1));
      float nx00 = mix(n000, n100, f.x);
      float nx10 = mix(n010, n110, f.x);
      float nx01 = mix(n001, n101, f.x);
      float nx11 = mix(n011, n111, f.x);
      return mix(mix(nx00, nx10, f.y), mix(nx01, nx11, f.y), f.z);
    }
    // 3D Billow puff (inverted ridge = puffy cauliflower cumulus domes)
    float billow3D(vec3 p) {
      float n = 1.0 - abs(noise3D(p) * 2.0 - 1.0);
      return n * n;
    }
    float billowFbm3D(vec3 p) {
      float v = 0.54 * billow3D(p);
      p = p * 2.06 + vec3(11.3, 7.1, 17.7);
      v += 0.28 * billow3D(p);
      p = p * 2.08 + vec3(5.9, 13.4, 9.2);
      v += 0.14 * billow3D(p);
      return v;
    }
    float billowFbmLight3D(vec3 p) {
      float v = 0.66 * billow3D(p);
      p = p * 2.06 + vec3(11.3, 7.1, 17.7);
      v += 0.34 * billow3D(p);
      return v;
    }
    // Dual-lobe Henyey-Greenstein volumetric phase function
    float phaseHG(float mu, float g) {
      float d = 1.0 + g * g - 2.0 * g * clamp(mu, -1.0, 1.0);
      return (1.0 - g * g) / (12.5663706 * d * sqrt(d));
    }
    vec3 srgbToLinear(vec3 c) { return pow(max(c, vec3(0.0)), vec3(2.2)); }

    // Ray-sphere intersection from planet surface (0, R_EARTH, 0) against concentric atmosphere shell R
    float raySphereTop(vec3 dir, float R_earth, float R_shell) {
      float b = R_earth * dir.y;
      float c = R_earth * R_earth - R_shell * R_shell;
      return -b + sqrt(max(0.0, b * b - c));
    }

    // True 3D sculpted volumetric cumulus density across full 360° planetary shell (h in [0..1])
    float sampleCloud3D(vec3 pos, float h) {
      vec3 wind = vec3(uTime * 0.048, 0.0, -uTime * 0.018);
      vec3 q = pos * 0.19 + wind;
      // Macro 3D weather clusters with distinct open golden-hour sky gaps between cloud banks
      float w1 = noise3D(q * 0.34 + vec3(2.4, 0.0, -1.8));
      float w2 = noise3D(q * 0.72 - vec3(4.1, 0.0, 3.2));
      float weather = 0.62 * w1 + 0.38 * w2;
      float cov = smoothstep(0.39, 0.74, weather);
      if (cov <= 0.001) return 0.0;

      // Cumulus vertical profile: crisp flat condensation base, towering mid-domes, rounded tops
      float topLimit = mix(0.46, 0.98, cov);
      float hGrad = smoothstep(0.0, 0.14, h) * smoothstep(topLimit, topLimit * 0.50, h);
      if (hGrad <= 0.001) return 0.0;

      // 3D billowing cumulus puffs + Nyquist-clean wispy edge erosion (zero slicing bands)
      float baseShape = billowFbm3D(q * 1.05 + vec3(0.0, -h * 0.30, 0.0));
      float detailErode = billow3D(q * 2.10 + vec3(0.0, h * 1.4, 0.0));
      float d = cov * hGrad * 2.05 - (1.0 - baseShape) * 0.58 - (1.0 - detailErode) * 0.20;
      return clamp(d * 2.10, 0.0, 1.0);
    }

    float sampleCloudLight3D(vec3 pos, float h) {
      vec3 wind = vec3(uTime * 0.048, 0.0, -uTime * 0.018);
      vec3 q = pos * 0.19 + wind;
      float weather = 0.62 * noise3D(q * 0.34 + vec3(2.4, 0.0, -1.8))
                    + 0.38 * noise3D(q * 0.72 - vec3(4.1, 0.0, 3.2));
      float cov = smoothstep(0.38, 0.74, weather);
      if (cov <= 0.001) return 0.0;
      float topLimit = mix(0.46, 0.98, cov);
      float hGrad = smoothstep(0.0, 0.14, h) * smoothstep(topLimit, topLimit * 0.50, h);
      if (hGrad <= 0.001) return 0.0;
      float baseShape = billow3D(q * 1.05 + vec3(0.0, -h * 0.30, 0.0));
      return clamp((cov * hGrad * 2.05 - (1.0 - baseShape) * 0.60) * 2.10, 0.0, 1.0);
    }

    void main() {
      vec3 dir = normalize(vWorldDir);
      vec3 sunD = normalize(uSunDir);
      float y = max(0.001, dir.y);
      float mu = dot(dir, sunD);

      // Physical twilight-limb Rayleigh/Ozone golden-hour gradient across full 360° dome
      vec3 colHorizon  = srgbToLinear(vec3(0.955, 0.818, 0.715));
      vec3 colRose     = srgbToLinear(vec3(0.848, 0.705, 0.688));
      vec3 colLavender = srgbToLinear(vec3(0.738, 0.642, 0.678));
      vec3 colZenith   = srgbToLinear(vec3(0.545, 0.495, 0.595));

      float elev = clamp(y / 0.36, 0.0, 1.0);
      vec3 skyCol = mix(colHorizon, colRose, smoothstep(0.0, 0.34, elev));
      skyCol = mix(skyCol, colLavender, smoothstep(0.28, 0.72, elev));
      skyCol = mix(skyCol, colZenith, smoothstep(0.66, 1.0, elev));

      // Mie forward-scattering golden solar aureole & 360° warm horizon belt
      float hgMie = phaseHG(mu, 0.68);
      float horizonBelt = exp(-y * 5.0);
      float sunAzim = smoothstep(-0.2, 0.95, mu);
      skyCol += srgbToLinear(vec3(1.0, 0.86, 0.62)) * (sunAzim * 0.48 + clamp(hgMie * 0.44, 0.0, 0.68)) * horizonBelt;

      // TRUE 360° 3D RAYMARCHED VOLUMETRIC CLOUDS (full upper hemisphere: front, back, sides, zenith)
      if (dir.y > 0.010) {
        const float R_EARTH  = 420.0;
        const float R_BOT    = 423.0;
        const float R_TOP    = 427.6;

        float tStart = raySphereTop(dir, R_EARTH, R_BOT);
        float tEnd   = raySphereTop(dir, R_EARTH, R_TOP);
        float marchLen = min(tEnd - tStart, 26.0);
        int maxSteps = uFastRefl > 0.5 ? 4 : int(uCloudSteps);
        float dt = marchLen / float(maxSteps);

        float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
        float hJit = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
        float t = tStart + dt * (0.25 + 0.50 * hJit);

        // Dual-lobe HG phase: strong golden silver-lining forward scatter + soft back-scatter
        float phase = mix(phaseHG(mu, 0.76), phaseHG(mu, -0.28), 0.30) * 4.5;
        vec3 sunCol   = srgbToLinear(vec3(1.00, 0.87, 0.64)) * 2.75;
        vec3 ambTop   = srgbToLinear(vec3(0.92, 0.78, 0.74)) * 0.94;
        vec3 ambBelly = srgbToLinear(vec3(0.36, 0.30, 0.45)) * 0.70;
        vec3 sandGlow = srgbToLinear(vec3(0.92, 0.68, 0.46)) * 0.26;

        vec3 accumLight = vec3(0.0);
        float transmittance = 1.0;

        for (int i = 0; i < 16; i++) {
          if (i >= maxSteps) break;
          vec3 p = vec3(0.0, R_EARTH, 0.0) + dir * t;
          float h = clamp((length(p) - R_BOT) / (R_TOP - R_BOT), 0.0, 1.0);
          float dens = sampleCloud3D(p - vec3(0.0, R_EARTH, 0.0), h);

          if (dens > 0.004) {
            float lightOD = 0.0;
            if (uFastRefl < 0.5) {
              float lStep = 1.25;
              int maxL = int(uLightSteps);
              for (int l = 1; l <= 3; l++) {
                if (l > maxL) break;
                float stepDist = float(l) * lStep * (1.0 + float(l) * 0.18);
                vec3 lp = p + sunD * stepDist;
                float lh = clamp((length(lp) - R_BOT) / (R_TOP - R_BOT), 0.0, 1.0);
                if (lh < 1.0) {
                  lightOD += sampleCloudLight3D(lp - vec3(0.0, R_EARTH, 0.0), lh) * lStep;
                }
              }
            } else {
              lightOD = dens * (1.0 - h) * 1.45;
            }
            // Multi-scattering approximation (2-octave Beer-Lambert + Schneider powder sugar effect)
            float beer1  = exp(-lightOD * 1.55);
            float beer2  = exp(-lightOD * 0.40) * 0.44;
            float powder = 1.0 - exp(-lightOD * 2.65);
            float direct = max(beer1 * (0.52 + powder * 1.35), beer2);

            // Height-based self-shadowing: bright golden-lit tops, cool lavender bellies + warm sand bounce
            vec3 ambLight = mix(ambBelly + sandGlow * (1.0 - h), ambTop, smoothstep(0.08, 0.85, h));
            vec3 stepLight = sunCol * direct * (0.42 + phase) + ambLight;

            float stepExt = dens * dt * 0.50;
            float stepTrans = exp(-stepExt);
            // Energy-conserving analytical step integration
            accumLight += transmittance * stepLight * (1.0 - stepTrans);
            transmittance *= stepTrans;
            if (transmittance < 0.025) break;
          }
          t += dt;
        }

        // Aerial perspective atmospheric blending toward the distant 360° horizon
        float horizFade = smoothstep(0.010, 0.10, dir.y) * exp(-tStart * 0.0085);
        skyCol = mix(skyCol, accumLight + skyCol * transmittance, horizFade);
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
      uniforms: { uSunDir: { value: sunDir.clone() }, uTime: { value: 0.0 }, uFastRefl: { value: 0.0 }, uCloudSteps: { value: isPhone ? 10.0 : 12.0 }, uLightSteps: { value: isPhone ? 2.0 : 3.0 } },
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

function createDesertTerrain(sunDir, isPhone = false) {
  const geometry = new THREE.PlaneGeometry(230, 185, isPhone ? 96 : 128, isPhone ? 80 : 104);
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
  const colDeepBed   = new THREE.Color('#7a947a');
  const colMidBed    = new THREE.Color('#c2aa7a');
  const colSubmerged = new THREE.Color('#d6b680');
  const colWetShore  = new THREE.Color('#c29460');
  const colMidSlope  = new THREE.Color('#efc482');
  const colSunCrest  = new THREE.Color('#fbd89c');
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
        float wetGloss = pow(1.0 - smoothstep(-0.04, 0.38, vTerrainWorldPos.y), 1.35);
        roughnessFactor = mix(roughnessFactor, 0.10, wetGloss * 0.92);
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
          float sparkle = step(0.990, glintNoise) * smoothstep(0.06, 0.28, vTerrainWorldPos.y) * smoothstep(0.25, 0.7, ndl) * (1.0 - smoothstep(10.0, 52.0, length(cameraPosition - vTerrainWorldPos)));
          reflectedLight.directSpecular += vec3(1.0, 0.88, 0.65) * sparkle * 0.42;

          // Real porous desert sand capillary wicking: water soaks ~0.35-0.55m up the beach slope
          float shoreNoise = (sNoise(vTerrainWorldPos.xz * 0.75) - 0.5) * 0.085 + (sNoise(vTerrainWorldPos.xz * 2.4) - 0.5) * 0.032;
          float wetY = vTerrainWorldPos.y - shoreNoise;
          // Continuous wet darkening from submerged bed (-0.6m) through waterline (0.0m) up to dry sand (+0.38m)
          float dampBand = (1.0 - smoothstep(-0.04, 0.36, wetY)) * smoothstep(-0.65, -0.04, vTerrainWorldPos.y);
          float soakCore = (1.0 - smoothstep(-0.02, 0.14, wetY)) * smoothstep(-0.45, -0.02, vTerrainWorldPos.y);
          vec3 vDir = normalize(cameraPosition - vTerrainWorldPos);
          float wetFresnel = 0.04 + 0.72 * pow(1.0 - clamp(dot(vec3(0.0, 1.0, 0.0), vDir), 0.0, 1.0), 4.0);
          // Water-filled sand pores darken diffuse albedo ~42% and add subtle wet sky sheen
          float subMask = 1.0 - smoothstep(-0.25, 0.04, vTerrainWorldPos.y);
          float bedVar = sNoise(vTerrainWorldPos.xz * 1.15) * 0.5 + sNoise(vTerrainWorldPos.xz * 3.1) * 0.5;
          // Natural submerged mineral/algae mottling on underwater pond bed so real refraction shows rich organic detail
          vec3 bedTint = mix(vec3(0.84, 0.88, 0.78), vec3(1.06, 0.98, 0.84), bedVar);
          reflectedLight.directDiffuse *= mix(vec3(1.0), bedTint, subMask * 0.55) * (1.0 - dampBand * 0.32 - soakCore * 0.14);
          reflectedLight.indirectDiffuse *= mix(vec3(1.0), bedTint, subMask * 0.45) * (1.0 - dampBand * 0.26 - soakCore * 0.12);
          reflectedLight.indirectSpecular += vec3(0.88, 0.72, 0.58) * soakCore * wetFresnel * 0.26;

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
          // Subtle natural dune micro-occlusion only (real directional shadows cast by every 3D palm & low plant)
          reflectedLight.directDiffuse *= (1.0 - fgShadow * 0.06);
          reflectedLight.indirectDiffuse *= (1.0 - fgShadow * 0.08);

          float bankUnder = smoothstep(5.4, 7.6, abs(vTerrainWorldPos.x)) * smoothstep(-10.5, -5.0, vTerrainWorldPos.z) * (1.0 - smoothstep(7.5, 11.0, vTerrainWorldPos.z));
          float bushContact = bankUnder * (0.62 + 0.38 * sNoise(vTerrainWorldPos.xz * 1.4));
          reflectedLight.directDiffuse *= (1.0 - bushContact * 0.16);
          reflectedLight.indirectDiffuse *= (1.0 - bushContact * 0.18);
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
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();
  return mesh;
}

function createOasisWater(sunDir, renderer, isPhone = false) {
  // Oversize water plane (30x26) so it extends cleanly into the surrounding desert banks;
  // hardware Z-buffer depthTest clips it at the EXACT rendered terrain intersection (ZERO gaps!)
  const WATER_W = 30.0, WATER_H = 26.0, WATER_CZ = 2.0;
  const segs = isPhone ? 52 : 72;
  const geometry = new THREE.PlaneGeometry(WATER_W, WATER_H, segs, segs);
  geometry.rotateX(-Math.PI * 0.5);
  geometry.translate(0.0, WATER_LEVEL, WATER_CZ);

  const pos = geometry.attributes.position;
  const depths = new Float32Array(pos.count);
  for (let i = 0; i < pos.count; i++) {
    depths[i] = Math.max(0.0, WATER_LEVEL - getTerrainHeight(pos.getX(i), pos.getZ(i)));
  }
  geometry.setAttribute('aDepth', new THREE.BufferAttribute(depths, 1));

  const gpgpu = renderer ? new GPGPUWater(renderer, isPhone ? 192 : 256, WATER_W, WATER_H) : null;
  const causticsGen = renderer ? new CausticsGenerator(new THREE.PlaneGeometry(2, 2, isPhone ? 48 : 64, isPhone ? 48 : 64), isPhone ? 256 : 512) : null;

  const isPortrait = typeof window !== 'undefined' && window.innerHeight > window.innerWidth;
  const reflW = isPhone ? (isPortrait ? 160 : 256) : 384;
  const reflH = isPhone ? (isPortrait ? 288 : 144) : 216;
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

      // Exact Water-Sim CausticsGenerator projected onto the real refracted seabed
      vec2 refrXZ = vWorldPos.xz + refrView.xz * min(optPath, 2.4) * 0.78;
      vec3 causLight = normalize(vec3(L.x * 0.35, max(0.78, L.y + 0.52), L.z * 0.35));
      vec3 refrLight = refract(-causLight, vec3(0.0, 1.0, 0.0), 1.0 / 1.333);
      vec2 refrSimUv = vec2(refrXZ.x / 30.0 + 0.5, 0.5 - (refrXZ.y - 2.0) / 26.0);
      vec2 poolXZ = vec2(refrSimUv.x * 2.0 - 1.0, 1.0 - refrSimUv.y * 2.0);
      vec2 causticsUv = clamp((poolXZ - refrLight.xz / refrLight.y) * 0.5 + 0.5, vec2(0.02), vec2(0.98));
      float shift = 0.0008;
      float cR = texture(uCausticsMap, causticsUv + shift).r;
      float cG = texture(uCausticsMap, causticsUv).r;
      float cB = texture(uCausticsMap, causticsUv - shift).r;
      vec3 rawCaus = max(vec3(0.0), vec3(cR, cG, cB) - 0.236);
      vec3 softCaus = (rawCaus * 1.35) / (vec3(1.0) + rawCaus * 2.25);
      float simInner = smoothstep(0.08, 0.16, min(min(vSimUv.x, 1.0 - vSimUv.x), min(vSimUv.y, 1.0 - vSimUv.y)));
      vec3 causticLin = softCaus * srgbToLinear(vec3(1.0, 0.90, 0.70)) * exp(-optPath * 0.28) * smoothstep(0.04, 0.26, optPath) * simInner;

      // 2. PHYSICAL COLOR ABSORPTION (BEER-LAMBERT LAW) + UNDERWATER VOLUMETRIC FOG
      // Pure water is colorless and transparent: red wavelengths absorb fastest, green moderate, blue slowest.
      // As optical path length increases, underwater land shifts naturally into deep turquoise-teal underwater fog.
      vec3 sigmaA = vec3(0.76, 0.18, 0.14);
      vec3 absorption = exp(-optPath * sigmaA);
      // Physical underwater volume fog (depth-attenuated in-scattered sunlight + sky ambient)
      float fogExtinction = 1.0 - exp(-optPath * 0.26);
      float sunPenetration = exp(-vertDepth * 0.28);
      vec3 underwaterFogCol = srgbToLinear(vec3(0.08, 0.44, 0.48)) * (0.48 + 0.52 * sunPenetration);
      vec3 transmitted = (underwaterLand + causticLin) * absorption;
      vec3 refractedCol = mix(transmitted, underwaterFogCol, fogExtinction * 0.68);

      // 3. REAL PLANAR REFLECTION OF 360° VOLUMETRIC SKY, DUNES, PALMS & ALL 3D PLANTS (LINEAR HDR)
      vec2 reflShift = vec2(simN.x * 0.26, simN.y * 0.40) * smoothstep(0.02, 0.22, vertDepth);
      vec2 reflUv = clamp(vec2(ndc.x, 1.0 - ndc.y) + reflShift, vec2(0.003), vec2(0.997));
      vec3 reflCol = texture(uReflectionMap, reflUv).rgb;

      // 4. TRUE DIELECTRIC SCHLICK FRESNEL (IOR 1.333 -> F0 = 0.02, pow 5.0)
      // At steep angles: ~98% transparent refracting real underwater land + absorption fog.
      // At grazing angles: smooth glassy mirror reflection of sky & environment.
      // At exact waterline (optPath -> 0): merges 100% seamlessly into wet sand with ZERO gap!
      float NoV = clamp(dot(N, V), 0.0, 1.0);
      float fresnel = (0.02 + 0.98 * pow(1.0 - NoV, 5.0)) * uReflectStrength;
      float shoreFade = smoothstep(0.0, 0.065, optPath);
      vec3 color = mix(refractedCol, reflCol, clamp(fresnel * shoreFade, 0.0, 0.96));

      // Crisp physical sun specular glint on GPGPU wave slopes
      vec3 H = normalize(L + V);
      float NoH = max(dot(N, H), 0.0);
      float sunSpec = pow(NoH, 320.0) * 2.2 + pow(NoH, 48.0) * 0.05;
      color += srgbToLinear(vec3(1.0, 0.86, 0.58)) * sunSpec * smoothstep(0.02, 0.14, optPath);

      fragColor = vec4(max(color, vec3(0.0)), 1.0);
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
  });

  const mesh = new THREE.Mesh(geometry, material);
  mesh.renderOrder = 2;
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();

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
    addDropWorld(-1.8, 1.2, 0.42, -0.028);
    addDropWorld(2.2, 3.0, 0.38, -0.022);
    for (let s = 0; s < 6; s++) gpgpu.step();
    gpgpu.updateNormals();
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
    let camMoved = !hasFirstRefl;
    if (!camMoved) {
      const a = camera.matrixWorld.elements, b = prevCamMat.elements;
      for (let i = 0; i < 16; i++) {
        if (Math.abs(a[i] - b[i]) > 1e-5) { camMoved = true; break; }
      }
    }
    const idleStride = isPhone ? 6 : 4;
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
    dispose: () => { if (gpgpu) gpgpu.dispose(); if (causticsGen) causticsGen.dispose(); reflectTarget.dispose(); },
  };
}

export { createSkyDome, createDesertTerrain, createOasisWater };

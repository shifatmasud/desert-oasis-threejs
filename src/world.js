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
    uniform float uFastRefl;
    in vec3 vWorldDir;
    out vec4 fragColor;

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
    float fbm3D(vec3 p) {
      float v = 0.52 * noise3D(p);
      p = p * 2.04 + vec3(11.3, 7.1, 17.7);
      v += 0.26 * noise3D(p);
      p = p * 2.04 + vec3(11.3, 7.1, 17.7);
      v += 0.13 * noise3D(p);
      return v;
    }
    float fbm3DLight(vec3 p) {
      float v = 0.65 * noise3D(p);
      p = p * 2.04 + vec3(11.3, 7.1, 17.7);
      v += 0.35 * noise3D(p);
      return v;
    }
    float phaseHG(float mu, float g) {
      float d = 1.0 + g * g - 2.0 * g * clamp(mu, -1.0, 1.0);
      return (1.0 - g * g) / (12.5663706 * d * sqrt(d));
    }
    vec3 srgbToLinear(vec3 c) { return pow(max(c, vec3(0.0)), vec3(2.2)); }

    float raySphereTop(vec3 dir, float R_earth, float R_shell) {
      float b = R_earth * dir.y;
      float c = R_earth * R_earth - R_shell * R_shell;
      return -b + sqrt(max(0.0, b * b - c));
    }

    float sampleCloud3D(vec3 pos, float h) {
      vec3 wind = vec3(uTime * 0.055, 0.0, -uTime * 0.022);
      vec3 q = pos * 0.22 + wind;
      float weather = 0.62 * noise3D(q * 0.34 + vec3(2.4, 0.0, -1.8))
                    + 0.38 * noise3D(q * 0.72 - vec3(4.1, 0.0, 3.2));
      float nDot = normalize(vec3(pos.x, 0.0, pos.z)).z;
      float rightBankBoost = smoothstep(-0.15, 0.55, normalize(vec3(pos.x, 0.0, pos.z)).x) * smoothstep(0.2, -0.4, nDot) * 0.14;
      float cov = clamp(weather + rightBankBoost - 0.41, 0.0, 1.0);
      if (cov <= 0.001) return 0.0;

      float hGrad = smoothstep(0.0, 0.18, h) * smoothstep(1.0, 0.58, h);
      float shape = fbm3D(q * 1.15);
      float erode = noise3D(q * 3.10 + vec3(0.0, h * 2.2, 0.0));
      float d = cov * hGrad * 2.45 - (1.0 - shape) * 0.44 - erode * 0.18;
      return clamp(d * 1.85, 0.0, 1.0);
    }
    float sampleCloudLight3D(vec3 pos, float h) {
      vec3 wind = vec3(uTime * 0.055, 0.0, -uTime * 0.022);
      vec3 q = pos * 0.22 + wind;
      float weather = 0.62 * noise3D(q * 0.34 + vec3(2.4, 0.0, -1.8))
                    + 0.38 * noise3D(q * 0.72 - vec3(4.1, 0.0, 3.2));
      float cov = clamp(weather - 0.38, 0.0, 1.0);
      if (cov <= 0.001) return 0.0;
      float hGrad = smoothstep(0.0, 0.18, h) * smoothstep(1.0, 0.58, h);
      return clamp((cov * hGrad * 2.45 - (1.0 - fbm3DLight(q * 1.15)) * 0.46) * 1.85, 0.0, 1.0);
    }

    void main() {
      vec3 dir = normalize(vWorldDir);
      vec3 sunD = normalize(uSunDir);
      float y = max(0.001, dir.y);
      float mu = dot(dir, sunD);

      vec3 colHorizon  = srgbToLinear(vec3(0.955, 0.818, 0.715));
      vec3 colRose     = srgbToLinear(vec3(0.848, 0.705, 0.688));
      vec3 colLavender = srgbToLinear(vec3(0.738, 0.642, 0.678));
      vec3 colZenith   = srgbToLinear(vec3(0.565, 0.505, 0.585));

      float elev = clamp(y / 0.34, 0.0, 1.0);
      vec3 skyCol = mix(colHorizon, colRose, smoothstep(0.0, 0.34, elev));
      skyCol = mix(skyCol, colLavender, smoothstep(0.28, 0.72, elev));
      skyCol = mix(skyCol, colZenith, smoothstep(0.66, 1.0, elev));

      float hgMie = phaseHG(mu, 0.68);
      float horizonBelt = exp(-y * 5.0);
      float sunAzim = smoothstep(-0.2, 0.95, mu);
      skyCol += srgbToLinear(vec3(1.0, 0.86, 0.62)) * (sunAzim * 0.48 + clamp(hgMie * 0.44, 0.0, 0.68)) * horizonBelt;

      if (dir.y > 0.012) {
        const float R_EARTH  = 420.0;
        const float R_BOT    = 423.2;
        const float R_TOP    = 426.6;
        const float R_CIRRUS = 432.0;

        float tCir = raySphereTop(dir, R_EARTH, R_CIRRUS);
        vec3 pCir = dir * tCir;
        vec3 qCir = pCir * vec3(0.045, 0.045, 0.085) + vec3(uTime * 0.008, 0.0, -uTime * 0.004);
        float cirN = fbm3D(qCir);
        float cirMask = smoothstep(0.50, 0.74, cirN) * smoothstep(0.02, 0.14, dir.y) * exp(-tCir * 0.006);
        vec3 cirLit = srgbToLinear(vec3(1.00, 0.88, 0.74)) * 1.30;
        vec3 cirShade = srgbToLinear(vec3(0.76, 0.60, 0.68));
        skyCol = mix(skyCol, mix(cirShade, cirLit, 0.58 + 0.42 * clamp(mu * 0.5 + 0.5, 0.0, 1.0)), cirMask * 0.55);

        float tStart = raySphereTop(dir, R_EARTH, R_BOT);
        float tEnd   = raySphereTop(dir, R_EARTH, R_TOP);
        float marchLen = min(tEnd - tStart, 42.0);
        int maxSteps = uFastRefl > 0.5 ? 5 : 10;
        float dt = marchLen / float(maxSteps);

        float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
        float t = tStart + dt * ign;

        float phase = mix(phaseHG(mu, 0.72), phaseHG(mu, -0.22), 0.32) * 3.8;
        vec3 sunCol  = srgbToLinear(vec3(1.00, 0.86, 0.64)) * 2.15;
        vec3 ambTop  = srgbToLinear(vec3(0.88, 0.74, 0.74)) * 0.92;
        vec3 ambBot  = srgbToLinear(vec3(0.54, 0.42, 0.54)) * 0.78;

        vec3 accumLight = vec3(0.0);
        float transmittance = 1.0;

        for (int i = 0; i < 10; i++) {
          if (i >= maxSteps) break;
          vec3 p = vec3(0.0, R_EARTH, 0.0) + dir * t;
          float h = clamp((length(p) - R_BOT) / (R_TOP - R_BOT), 0.0, 1.0);
          float dens = sampleCloud3D(p - vec3(0.0, R_EARTH, 0.0), h);

          if (dens > 0.004) {
            float lightOD = 0.0;
            if (uFastRefl < 0.5) {
              float lStep = 1.05;
              for (int l = 1; l <= 3; l++) {
                vec3 lp = p + sunD * (float(l) * lStep);
                float lh = clamp((length(lp) - R_BOT) / (R_TOP - R_BOT), 0.0, 1.0);
                if (lh < 1.0) {
                  lightOD += sampleCloudLight3D(lp - vec3(0.0, R_EARTH, 0.0), lh) * lStep;
                }
              }
            } else {
              lightOD = dens * (1.0 - h) * 1.2;
            }
            float beer   = exp(-lightOD * 1.45);
            float powder = 1.0 - exp(-lightOD * 2.80);
            float direct = mix(beer, beer * powder * 2.1, 0.52);

            vec3 stepLight = sunCol * direct * (0.45 + phase) + mix(ambBot, ambTop, h);
            float stepExt = dens * dt * 0.48;
            float stepTrans = exp(-stepExt);
            accumLight += transmittance * stepLight * (1.0 - stepTrans);
            transmittance *= stepTrans;
            if (transmittance < 0.03) break;
          }
          t += dt;
        }

        float horizFade = smoothstep(0.012, 0.11, dir.y) * exp(-tStart * 0.011);
        vec3 finalCloud = mix(skyCol, accumLight + skyCol * transmittance, horizFade);
        skyCol = finalCloud;
      }
      fragColor = vec4(max(skyCol, vec3(0.0)) * 0.94, 1.0);
    }
  `;
  const mesh = new THREE.Mesh(
    new THREE.SphereGeometry(260, 32, 20),
    new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader,
      fragmentShader,
      uniforms: { uSunDir: { value: sunDir.clone() }, uTime: { value: 0.0 }, uFastRefl: { value: 0.0 } },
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

function createDesertTerrain(sunDir) {
  const geometry = new THREE.PlaneGeometry(230, 185, 92, 76);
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
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();
  return mesh;
}

function createOasisWater(sunDir, renderer) {
  const WATER_W = 26.0, WATER_H = 22.0, WATER_CZ = 2.0;
  const geometry = new THREE.PlaneGeometry(WATER_W, WATER_H, 52, 52);
  geometry.rotateX(-Math.PI * 0.5);
  geometry.translate(0.0, WATER_LEVEL, WATER_CZ);

  const pos = geometry.attributes.position;
  const depths = new Float32Array(pos.count);
  for (let i = 0; i < pos.count; i++) {
    depths[i] = Math.max(0.0, WATER_LEVEL - getTerrainHeight(pos.getX(i), pos.getZ(i)));
  }
  geometry.setAttribute('aDepth', new THREE.BufferAttribute(depths, 1));

  const gpgpu = renderer ? new GPGPUWater(renderer, 256, WATER_W, WATER_H) : null;
  const causticsGen = renderer ? new CausticsGenerator(new THREE.PlaneGeometry(2, 2, 64, 64), 512) : null;

  const isMobileRt = (typeof window !== 'undefined') && (/Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) || Math.min(window.innerWidth || 1280, window.innerHeight || 720) <= 520);
  const reflectTarget = new THREE.WebGLRenderTarget(isMobileRt ? 256 : 384, isMobileRt ? 144 : 216, {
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
      p.y += (sim.r * 0.16 + amb) * waveMask;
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
      float eps = 0.055;
      vec2 uv1 = vec2(p.x * 0.90 + p.y * 0.32, p.y * 2.35 - p.x * 0.22) + vec2(t * 0.11, t * 0.06);
      vec2 uv2 = vec2(p.x * 1.75 - p.y * 0.45, p.y * 4.40 + p.x * 0.36) - vec2(t * 0.15, -t * 0.09);
      vec2 uv3 = vec2(p.x * 3.10 + p.y * 0.55, p.y * 7.80 - p.x * 0.45) + vec2(-t * 0.20, t * 0.14);
      float h0 = noise(uv1) * 0.48 + noise(uv2) * 0.34 + noise(uv3) * 0.18;
      float hx = noise(uv1 + vec2(eps, 0.0)) * 0.48 + noise(uv2 + vec2(eps, 0.0)) * 0.34 + noise(uv3 + vec2(eps, 0.0)) * 0.18;
      float hz = noise(uv1 + vec2(0.0, eps * 1.7)) * 0.48 + noise(uv2 + vec2(0.0, eps * 1.7)) * 0.34 + noise(uv3 + vec2(0.0, eps * 1.7)) * 0.18;
      float s = 0.072;
      return vec3((h0 - hx) * s / eps, 1.0, (h0 - hz) * s / eps);
    }

    void main() {
      float depth = max(vDepth, 0.0);
      if (depth <= 0.002) discard;

      vec3 ambN = getAmbientNormal(vWorldPos.xz, uTime);
      vec2 windWarp = ambN.xz * 0.0085;
      vec4 sim = texture(uWaterSim, clamp(vSimUv + windWarp, vec2(0.01), vec2(0.99)));
      float gust1 = noise(vWorldPos.xz * 1.45 + vec2(uTime * 0.22, -uTime * 0.14));
      float gust2 = noise(vWorldPos.xz * 3.80 - vec2(uTime * 0.34, uTime * 0.26));
      float gustMod = 0.62 + 0.52 * gust1 + 0.26 * (gust2 - 0.5);
      vec2 simN = sim.ba * smoothstep(0.03, 0.28, depth) * gustMod;
      float simMag = length(simN);

      float foot = max(length(dFdx(vWorldPos.xz)), length(dFdy(vWorldPos.xz)));
      float chopAA = exp(-foot * 11.0);
      vec2 chopUv1 = vWorldPos.xz * 3.4 + vec2(uTime * 0.55, -uTime * 0.38);
      vec2 chopUv2 = vWorldPos.xz * 5.8 - vec2(uTime * 0.72, uTime * 0.46);
      vec2 capChop = vec2(
        (noise(chopUv1) - 0.5) * 0.68 + (noise(chopUv2) - 0.5) * 0.32,
        (noise(chopUv1 + vec2(3.7, 1.9)) - 0.5) * 0.68 + (noise(chopUv2 + vec2(2.1, 4.3)) - 0.5) * 0.32
      ) * smoothstep(0.018, 0.14, simMag) * 0.18 * chopAA;

      vec2 totalXZ = ambN.xz * 1.08 + simN * 1.24 + capChop;
      vec3 N = normalize(vec3(totalXZ.x, 1.0, totalXZ.y));
      vec3 V = normalize(cameraPosition - vWorldPos);
      vec3 L = normalize(uSunDir);

      vec3 refrView = refract(-V, N, 1.0 / 1.333);
      float viewPath = depth / max(0.32, abs(refrView.y));
      vec2 refrXZ = vWorldPos.xz + refrView.xz * min(viewPath, 2.0) * 0.78;
      vec3 scanBed = texture(uSandDiff, refrXZ * 0.48).rgb;
      float bedRip = (texture(uDuneRippleNor, refrXZ * 0.26).x - 0.5) * 0.22;
      vec3 wetSandTone = mix(vec3(0.68, 0.56, 0.40), vec3(0.88, 0.76, 0.56), smoothstep(0.02, 0.38, depth));
      vec3 submergedSand = mix(wetSandTone, scanBed * vec3(1.08, 0.96, 0.76), 0.38) + vec3(bedRip * 0.24);

      vec3 causLight = normalize(vec3(L.x * 0.35, max(0.78, L.y + 0.52), L.z * 0.35));
      vec3 refrLight = refract(-causLight, vec3(0.0, 1.0, 0.0), 1.0 / 1.333);
      vec2 refrSimUv = vec2(refrXZ.x / 26.0 + 0.5, 0.5 - (refrXZ.y - 2.0) / 22.0);
      vec2 poolXZ = vec2(refrSimUv.x * 2.0 - 1.0, 1.0 - refrSimUv.y * 2.0);
      vec2 causticsUv = clamp((poolXZ - refrLight.xz / refrLight.y) * 0.5 + 0.5, vec2(0.02), vec2(0.98));
      float shift = 0.0008;
      float cR = texture(uCausticsMap, causticsUv + shift).r;
      float cG = texture(uCausticsMap, causticsUv).r;
      float cB = texture(uCausticsMap, causticsUv - shift).r;
      vec3 rawCaus = max(vec3(0.0), vec3(cR, cG, cB) - 0.205);
      vec3 softCaus = (rawCaus * 1.15) / (vec3(1.0) + rawCaus * 2.35);
      float ambC = pow(0.5 + 0.5 * sin(refrXZ.x * 3.8 + sin(refrXZ.y * 2.9 + uTime * 0.85)) * cos(refrXZ.y * 3.5 - uTime * 0.65), 3.0);
      float waveCaus = smoothstep(0.025, 0.18, simMag) * (0.10 + 0.16 * ambC);
      vec3 causticColor = (softCaus + vec3(ambC * 0.11 + waveCaus)) * vec3(1.0, 0.91, 0.72);
      float simInner = smoothstep(0.11, 0.20, min(min(vSimUv.x, 1.0 - vSimUv.x), min(vSimUv.y, 1.0 - vSimUv.y)));
      causticColor *= clamp(1.0 - depth * 0.24, 0.0, 1.0) * smoothstep(0.14, 0.40, depth) * simInner;
      submergedSand += causticColor;

      float backLeftBay = smoothstep(3.2, -7.8, vWorldPos.x) * smoothstep(5.5, -5.2, vWorldPos.z);
      float farBankShade = smoothstep(0.5, -6.5, vWorldPos.z);
      float optDepth = min(viewPath, depth * 2.2) * (0.86 + backLeftBay * 0.62 + farBankShade * 0.32);
      vec3 transmittance = exp(-optDepth * vec3(1.52, 0.38, 0.34));
      vec3 shallowAqua = vec3(0.34, 0.82, 0.78);
      vec3 deepTeal = vec3(0.07, 0.44, 0.50);
      vec3 scatterCol = mix(shallowAqua, deepTeal, clamp(depth * 0.32 + backLeftBay * 0.58 + farBankShade * 0.36, 0.0, 1.0));
      vec3 waterBody = submergedSand * vec3(0.86, 0.88, 0.84) * transmittance + scatterCol * (1.0 - transmittance);

      float edgeClarity = smoothstep(0.06, 0.42, depth);
      vec2 ndc = (vClipPos.xy / vClipPos.w) * 0.5 + 0.5;
      vec2 reflShift = (vec2(ambN.x * 0.075, ambN.z * 0.13) + vec2(simN.x * 0.24 + capChop.x * 0.18, simN.y * 0.36 + capChop.y * 0.26)) * mix(0.42, 1.0, edgeClarity);
      vec2 baseUV = vec2(ndc.x, 1.0 - ndc.y) + reflShift;
      vec3 reflCol =
        texture(uReflectionMap, clamp(baseUV + vec2(-0.0016, 0.0), 0.004, 0.996)).rgb * 0.20 +
        texture(uReflectionMap, clamp(baseUV,                      0.004, 0.996)).rgb * 0.60 +
        texture(uReflectionMap, clamp(baseUV + vec2( 0.0016, 0.0), 0.004, 0.996)).rgb * 0.20;

      vec3 R = reflect(-V, N);
      float rUp = clamp(R.y, 0.0, 1.0);
      vec3 skyHoriz = vec3(0.96, 0.76, 0.56);
      vec3 skyMid   = vec3(0.70, 0.58, 0.56);
      vec3 skyZen   = vec3(0.08, 0.24, 0.32);
      vec3 reflSky  = mix(skyHoriz, mix(skyMid, skyZen, smoothstep(0.12, 0.46, rUp)), smoothstep(0.02, 0.22, rUp));
      float centerBack = exp(-(vWorldPos.x * vWorldPos.x / 34.0 + (vWorldPos.z + 1.2) * (vWorldPos.z + 1.2) / 28.0));
      float waveTilt = smoothstep(0.02, 0.16, simMag);
      reflCol = mix(reflCol, mix(reflCol, reflSky, 0.36), waveTilt);
      reflCol = mix(reflCol, max(reflCol, vec3(0.92, 0.76, 0.64) * 0.85), centerBack * 0.34);

      float NoV = clamp(dot(N, V), 0.0, 1.0);
      float fresnel = (0.02 + 0.94 * pow(1.0 - NoV, 5.0)) * uReflectStrength;
      vec3 color = mix(waterBody, reflCol, clamp(fresnel * edgeClarity, 0.05, 0.78));
      color += vec3(0.28, 0.19, 0.13) * centerBack * 0.14;

      vec3 H = normalize(L + V);
      float NoH = max(dot(N, H), 0.0);
      float sunGlint = pow(NoH, 195.0) * 1.55 * chopAA;
      float sunSheen = pow(NoH, 38.0) * 0.18;
      float waveVis = smoothstep(0.04, 0.18, depth);
      color += vec3(1.0, 0.84, 0.56) * (sunGlint + sunSheen) * waveVis;

      float frontRightMask = clamp(smoothstep(2.8, 7.6, vWorldPos.z) * 0.85 + smoothstep(4.5, 8.8, vWorldPos.x) * 0.75, 0.0, 1.0);
      float smoothWave = sin(vWorldPos.x * 1.15 + vWorldPos.z * 0.55 + uTime * 0.35) * 0.016
                       + (noise(vWorldPos.xz * 2.1 + vec2(uTime * 0.06, -uTime * 0.04)) - 0.5) * 0.042;
      float waveDepth = depth + smoothWave;
      float swashLip = exp(-abs(waveDepth - 0.022) / 0.015) * smoothstep(0.003, 0.014, waveDepth);
      float meniscusShimmer = smoothstep(0.28, 0.82, noise(vWorldPos.xz * 6.5 - vec2(uTime * 0.16, uTime * 0.10))) * (0.65 + 0.35 * noise(vWorldPos.xz * 19.0));
      float lipMask = swashLip * frontRightMask * meniscusShimmer;
      color = mix(color, vec3(0.94, 0.96, 0.92), lipMask * 0.62);
      color += vec3(0.28, 0.26, 0.20) * lipMask * 0.44;

      float bankContact = (1.0 - smoothstep(0.02, 0.32, depth)) * (1.0 - frontRightMask * 0.85);
      color *= (1.0 - bankContact * 0.26);

      float organicDepth = max(0.0, waveDepth);
      float edgeAA = max(0.008, fwidth(organicDepth) * 1.15);
      float alpha = smoothstep(0.0, edgeAA + 0.006, organicDepth);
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
    },
    transparent: true,
    depthWrite: false,
  });

  const mesh = new THREE.Mesh(geometry, material);
  mesh.renderOrder = 2;
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();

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
  let reflFrame = 0;
  let causFrame = 0;
  let reflectExclude = null;
  let skyReflUniform = null;

  mesh.update = (rend, scene, camera, dt) => {
    material.uniforms.uTime.value += dt;
    updateSpray(dt);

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

    const stepMod = isMobileRt ? 4 : 2;
    if ((reflFrame++ % stepMod) !== 0) return;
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

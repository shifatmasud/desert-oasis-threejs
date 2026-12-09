import * as THREE from 'three';
import { clamp, REAL_SCANS, getTerrainHeight, getBasinSignedDistance, createRng } from './assets.js';

function createPalmGrove(sunDir, renderer, isPhone = false, bakedGITex = null) {
  const group = new THREE.Group();
  const windUniforms = {
    uTime: { value: 0 },
    uSunDir: { value: sunDir.clone() },
    uSssColor: { value: new THREE.Color('#8db23e') },
    uSssStrength: { value: 1.06 },
    uWindAmp: { value: 0.16 },
    uDirectGrade: { value: 1.0 },
    uShadowMap: { value: null },
    uShadowMatrix: { value: new THREE.Matrix4() },
    uShadowTexel: { value: new THREE.Vector2(1.0 / (isPhone ? 768 : 1024), 1.0 / (isPhone ? 768 : 1024)) },
    uHasShadow: { value: 0.0 },
    uBakedGI: { value: bakedGITex },
    uHasGI: { value: bakedGITex ? 1.0 : 0.0 },
  };

  const frondMaterial = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    side: THREE.DoubleSide,
    toneMapped: false,
    uniforms: {
      uTime: windUniforms.uTime,
      uSunDir: windUniforms.uSunDir,
      uSssColor: windUniforms.uSssColor,
      uSssStrength: windUniforms.uSssStrength,
      uWindAmp: windUniforms.uWindAmp,
      uDirectGrade: windUniforms.uDirectGrade,
      uShadowMap: windUniforms.uShadowMap,
      uShadowMatrix: windUniforms.uShadowMatrix,
      uHasShadow: windUniforms.uHasShadow,
      uBakedGI: windUniforms.uBakedGI,
      uHasGI: windUniforms.uHasGI,
    },
    vertexShader: /* glsl */ `
      in vec3 color;
      uniform float uTime;
      uniform vec3 uSunDir;
      uniform vec3 uSssColor;
      uniform float uSssStrength;
      uniform float uWindAmp;
      uniform float uDirectGrade;
      uniform sampler2D uShadowMap;
      uniform mat4 uShadowMatrix;
      uniform float uHasShadow;
      uniform sampler2D uBakedGI;
      uniform float uHasGI;
      out vec3 vFinalColor;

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
        gc += (1.0 - gc) * vec3(0.018, 0.028, 0.032) * shadowMist;
        gc *= mix(vec3(0.96, 0.98, 1.04), vec3(1.02, 1.01, 0.98), smoothstep(0.22, 0.85, luma));
        // Gentle peaceful contrast & richer lush palm green saturation
        gc = mix(gc, gc * gc * (3.0 - 2.0 * gc), 0.12);
        float nl = dot(gc, vec3(0.299, 0.587, 0.114));
        gc = mix(vec3(nl), gc, 1.12);
        return clamp(gc, 0.0, 1.0);
      }

      void main() {
        vec3 pos = position;
        vec4 instOrig = vec4(0.0, 0.0, 0.0, 1.0);
        #ifdef USE_INSTANCING
          instOrig = instanceMatrix * instOrig;
        #endif
        vec3 wOrig = (modelMatrix * instOrig).xyz;
        float phase = dot(wOrig.xz, vec2(0.7, 0.5)) + wOrig.y * 0.35;
        float t = clamp(uv.y, 0.0, 1.0);
        float t2 = t * t;
        float f = clamp(abs(uv.x - 0.5) * 2.0, 0.0, 1.0);
        float f2 = f * f;

        // Articulated skeletal bone-chain flexion (arc-length-preserving pitch, yaw & axial twist like a SkinnedMesh)
        float gust = sin(uTime * 1.35 + phase) * 0.65 + sin(uTime * 2.55 + phase * 1.8) * 0.35;
        float sway = sin(uTime * 1.02 + phase) * 0.68 + sin(uTime * 2.15 + phase * 1.5) * 0.32;
        float twist = sin(uTime * 1.48 + phase * 1.3) * 0.28 * uWindAmp;

        // Progressive bone pitch (downward gravity arch + wind flex), lateral yaw, and rachis torsion
        float pitchAng = (0.06 + gust * uWindAmp * 0.46) * t2;
        float yawAng   = sway * uWindAmp * 0.34 * t2;
        float rollAng  = twist * t;

        // Smooth, kink-free secondary leaflet tip flutter (pure continuous C-infinity flexion)
        float leafFlex = sin(uTime * 2.6 + phase + t * 5.0) * 0.16 * uWindAmp * f2;
        pos.y -= leafFlex * f * 0.18;

        // Rotate position & normal by skeletal bone-chain matrices (rotZ -> rotY -> rotX)
        float cp = cos(pitchAng), sp = sin(pitchAng);
        float cy = cos(yawAng),   sy = sin(yawAng);
        float cr = cos(rollAng),  sr = sin(rollAng);

        // Axial roll around Z (rachis)
        vec3 p1 = vec3(pos.x * cr - pos.y * sr, pos.x * sr + pos.y * cr, pos.z);
        vec3 n1 = vec3(normal.x * cr - normal.y * sr, normal.x * sr + normal.y * cr, normal.z);
        // Pitch bend around X (arc-preserving downward curve)
        vec3 p2 = vec3(p1.x, p1.y * cp - p1.z * sp, p1.y * sp + p1.z * cp);
        vec3 n2 = vec3(n1.x, n1.y * cp - n1.z * sp, n1.y * sp + n1.z * cp);
        // Lateral yaw around Y
        pos = vec3(p2.x * cy + p2.z * sy, p2.y, -p2.x * sy + p2.z * cy);
        vec3 lNorm = vec3(n2.x * cy + n2.z * sy, n2.y, -n2.x * sy + n2.z * cy);

        vec4 lPos = vec4(pos, 1.0);
        #ifdef USE_INSTANCING
          lPos = instanceMatrix * lPos;
          lNorm = mat3(instanceMatrix) * lNorm;
        #endif
        vec4 worldPos = modelMatrix * lPos;
        vec3 wPos = worldPos.xyz;
        vec3 upN = normalize(mat3(modelMatrix) * lNorm);
        vec3 viewDir = normalize(cameraPosition - wPos);
        vec3 n = dot(upN, viewDir) < 0.0 ? -upN : upN;

        // Two-sided translucent foliage lighting (prevents L/R frond sides from snapping to opposite brightness near grazing angles)
        float crownAO = smoothstep(0.04, 0.40, uv.y);
        vec3 albedo = color * mix(0.66, 1.0, crownAO);
        vec3 sunD = normalize(uSunDir);
        float ndl = max(dot(upN, sunD), 0.0) * 0.35 + abs(dot(upN, sunD)) * 0.65;
        vec3 hemiCol = mix(vec3(0.74, 0.62, 0.48), vec3(0.28, 0.56, 0.84), abs(upN.y) * 0.5 + 0.5) * 1.05;
        vec3 sunCol = vec3(1.0, 0.94, 0.82) * (3.65 * 0.31830989);
        float pShadow = 1.0;
        if (uHasShadow > 0.5) {
          vec4 sc4 = uShadowMatrix * vec4(wPos + upN * 0.08, 1.0);
          vec3 sc = sc4.xyz / sc4.w;
          if (sc.x > 0.002 && sc.x < 0.998 && sc.y > 0.002 && sc.y < 0.998 && sc.z <= 1.0) {
            pShadow = mix(0.66, 1.0, step(sc.z - 0.0028, texture(uShadowMap, sc.xy).r));
          }
        }
        vec4 bakedGI = vec4(0.32, 0.28, 0.20, 1.0);
        if (uHasGI > 0.5) {
          vec2 giUv = clamp(vec2((wPos.x + 42.0) / 84.0, (wPos.z + 42.0) / 68.0), vec2(0.004), vec2(0.996));
          bakedGI = texture(uBakedGI, giUv);
        }
        // Baked GI: palm frond undersides & crowns catch real turquoise lagoon + sunlit sand radiosity
        float underMask = clamp(0.60 - upN.y * 0.45, 0.0, 1.0);
        vec3 giFill = bakedGI.rgb * (0.28 + underMask * 0.44);
        vec3 lin = albedo * (hemiCol * 0.31830989 * mix(0.72, 1.0, bakedGI.a) + giFill + sunCol * ndl * pShadow);

        float bs0 = clamp(dot(viewDir, -sunD), 0.0, 1.0);
        float backScatter = bs0 * bs0;
        float rf0 = 1.0 - abs(dot(n, viewDir));
        float rimFactor = rf0 * sqrt(rf0);
        float sunWrap = clamp(dot(n, sunD) * 0.5 + 0.5, 0.0, 1.0);
        float tipMask = smoothstep(0.12, 0.96, uv.y);
        float edgeMask = smoothstep(0.15, 0.48, abs(uv.x - 0.5));
        float sss = (backScatter * 0.85 + rimFactor * smoothstep(0.35, 0.92, sunWrap) * 0.42) * (tipMask * 0.70 + edgeMask * 0.35) * uSssStrength;
        float sandBounce = clamp(0.55 - n.y * 0.45, 0.0, 1.0);
        // Warm desert sand bounce + real 550-580nm chlorophyll SSS + Phoenix dactylifera glaucous wax cuticle sheen
        lin += albedo * vec3(0.36, 0.32, 0.20) * (0.24 + sandBounce * 0.38) * crownAO;
        lin += uSssColor * albedo * (sss * 1.15) * crownAO;
        lin += vec3(0.42, 0.56, 0.36) * rimFactor * (0.12 + 0.14 * sunWrap) * crownAO;

        vec4 mvPos = viewMatrix * worldPos;
        float fogDepth = -mvPos.z;
        float fogFactor = smoothstep(78.0, 250.0, fogDepth);
        lin = mix(lin, vec3(0.612, 0.730, 0.774), fogFactor);
        vFinalColor = uDirectGrade > 0.5 ? oasisGrade(lin) : lin;
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: /* glsl */ `
      precision mediump float;
      in vec3 vFinalColor;
      out vec4 fragColor;
      void main() { fragColor = vec4(vFinalColor, 1.0); }
    `,
  });

  const trunkMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    toneMapped: false,
    uniforms: {
      uMap: { value: REAL_SCANS.barkDiff },
      uSunDir: { value: sunDir.clone() },
      uDirectGrade: windUniforms.uDirectGrade,
      uShadowMap: windUniforms.uShadowMap,
      uShadowMatrix: windUniforms.uShadowMatrix,
      uShadowTexel: windUniforms.uShadowTexel,
      uHasShadow: windUniforms.uHasShadow,
      uBakedGI: windUniforms.uBakedGI,
      uHasGI: windUniforms.uHasGI,
    },
    vertexShader: /* glsl */ `
      uniform mat4 uShadowMatrix;
      out vec2 vUv;
      out vec3 vWPos;
      out vec3 vWNorm;
      out vec4 vShadowCoord;
      out float vFogDepth;
      void main() {
        vUv = uv;
        vec4 worldPos = modelMatrix * vec4(position, 1.0);
        vWPos = worldPos.xyz;
        vWNorm = normalize(mat3(modelMatrix) * normal);
        vShadowCoord = uShadowMatrix * vec4(worldPos.xyz + vWNorm * 0.045, 1.0);
        vec4 mvPos = viewMatrix * worldPos;
        vFogDepth = -mvPos.z;
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: /* glsl */ `
      precision mediump float;
      uniform sampler2D uMap;
      uniform vec3 uSunDir;
      uniform float uDirectGrade;
      uniform sampler2D uShadowMap;
      uniform vec2 uShadowTexel;
      uniform float uHasShadow;
      uniform sampler2D uBakedGI;
      uniform float uHasGI;
      in vec2 vUv;
      in vec3 vWPos;
      in vec3 vWNorm;
      in vec4 vShadowCoord;
      in float vFogDepth;
      out vec4 fragColor;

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
        vec3 barkTex = texture(uMap, vUv).rgb;
        float ringBand = 0.62 + 0.38 * sin(vWPos.y * 24.0 + sin(vWPos.x * 6.0) * 0.9);
        vec3 albedo = barkTex * vec3(0.46, 0.38, 0.24) * ringBand;
        vec3 bN = normalize(vWNorm);
        vec3 bV = normalize(cameraPosition - vWPos);
        vec3 sunD = normalize(uSunDir);
        float ndl = max(dot(bN, sunD), 0.0);
        vec3 hemiCol = mix(vec3(0.74, 0.62, 0.48), vec3(0.28, 0.56, 0.84), bN.y * 0.5 + 0.5) * 1.05;
        vec3 sunCol = vec3(1.0, 0.94, 0.82) * (3.65 * 0.31830989);
        float tShadow = 1.0;
        if (uHasShadow > 0.5) {
          vec3 sc = vShadowCoord.xyz / vShadowCoord.w;
          if (sc.x > 0.002 && sc.x < 0.998 && sc.y > 0.002 && sc.y < 0.998 && sc.z <= 1.0) {
            float cz = sc.z - 0.0018;
            vec2 t = uShadowTexel * 1.3;
            float s0 = step(cz, texture(uShadowMap, sc.xy + vec2(-t.x, -t.y)).r);
            float s1 = step(cz, texture(uShadowMap, sc.xy + vec2( t.x,  t.y)).r);
            tShadow = mix(0.44, 1.0, (s0 + s1) * 0.5);
          }
        }
        vec4 bakedGI = vec4(0.32, 0.28, 0.20, 1.0);
        if (uHasGI > 0.5) {
          vec2 giUv = clamp(vec2((vWPos.x + 42.0) / 84.0, (vWPos.z + 42.0) / 68.0), vec2(0.004), vec2(0.996));
          bakedGI = texture(uBakedGI, giUv);
        }
        float trunkAO = mix(0.58, 1.0, bakedGI.a);
        vec3 lin = albedo * (hemiCol * 0.31830989 * trunkAO + bakedGI.rgb * 0.42 + sunCol * ndl * tShadow);
        float br0 = 1.0 - clamp(dot(bN, bV), 0.0, 1.0);
        float bTightRim = br0 * br0 * smoothstep(-0.05, 0.70, dot(bN, sunD)) * tShadow;
        lin += vec3(0.058, 0.019, 0.007) * 0.28 + vec3(1.0, 0.94, 0.82) * bTightRim * 0.75 + albedo * vec3(0.36, 0.24, 0.14) * 0.26;
        float fogFactor = smoothstep(78.0, 250.0, vFogDepth);
        lin = mix(lin, vec3(0.612, 0.730, 0.774), fogFactor);
        fragColor = vec4(uDirectGrade > 0.5 ? oasisGrade(lin) : lin, 1.0);
      }
    `,
  });

  function createFrondGeo() {
    const positions = [], uvs = [], colors = [], indices = [];
    const rng = createRng(51231);
    const baseLength = 3.85;
    const rachisSegs = isPhone ? 12 : 16;

    // Natural proud Phoenix dactylifera arching rachis (sweeps up out of crown, then curves gracefully outward)
    function rachisPos(t) {
      const z = t * baseLength;
      const y = Math.sin(t * Math.PI * 0.74) * 0.82 - Math.pow(t, 2.25) * 1.18;
      return [0.0, y, z];
    }
    function rachisTangent(t) {
      const dt = 0.01;
      const a = rachisPos(Math.max(0, t - dt));
      const b = rachisPos(Math.min(1, t + dt));
      const dy = b[1] - a[1], dz = b[2] - a[2];
      const len = Math.hypot(dy, dz) || 1;
      return [0.0, dy / len, dz / len];
    }

    // Tapered 3-sided central rachis spine (warm olive-tan)
    const rBaseIdx = positions.length / 3;
    for (let i = 0; i <= rachisSegs; i++) {
      const t = i / rachisSegs;
      const [rx, ry, rz] = rachisPos(t);
      const rad = (1.0 - t * 0.85) * 0.030 + 0.004;
      const cr = THREE.MathUtils.lerp(0.32, 0.42, t);
      const cg = THREE.MathUtils.lerp(0.36, 0.44, t);
      const cb = THREE.MathUtils.lerp(0.16, 0.20, t);
      const ring = [
        [rx,       ry + rad * 0.85, rz],
        [rx - rad, ry - rad * 0.65, rz],
        [rx + rad, ry - rad * 0.65, rz],
      ];
      for (let k = 0; k < 3; k++) {
        positions.push(ring[k][0], ring[k][1], ring[k][2]);
        uvs.push(0.5, t);
        colors.push(cr, cg, cb);
      }
      if (i < rachisSegs) {
        const a = rBaseIdx + i * 3, b = a + 3;
        indices.push(a, b, a+1,  a+1, b, b+1);
        indices.push(a+1, b+1, a+2,  a+2, b+1, b+2);
        indices.push(a+2, b+2, a,  a, b+2, b);
      }
    }

    // 1 canonical symmetric 3D leaflet-pair group (5 smooth curve segments, zero randomness) reused along the spine
    const pairs = isPhone ? 36 : 44, leafSegs = 5;
    const colBase = new THREE.Color('#243e12');
    const colMid  = new THREE.Color('#3e631e');
    const colTip  = new THREE.Color('#638232');
    const tmpCol  = new THREE.Color();

    // Build ONE canonical unit leaflet-pair template (exact X-mirror twins, true constant-curvature circular arc, zero elbow kink)
    const sweepFwd = 0.68;
    const startPitch = 0.14;  // gentle upward launch from spine
    const bendArc = 0.78;     // uniform constant-curvature downward arch (~45 deg total, zero elbow kink)
    const unitPair = [];
    for (const side of [-1, 1]) {
      // Horizontal unit launch direction in XZ plane
      const hx = side * Math.cos(sweepFwd);
      const hz = Math.sin(sweepFwd);

      // Exact mirror-symmetric horizontal orthogonal blade width vector
      const wx = -side * hz, wy = 0.0, wz = side * hx;

      const rings = [];
      let arcR = 0.0, arcY = 0.0;
      const ds = 1.0 / leafSegs;
      for (let seg = 0; seg <= leafSegs; seg++) {
        const f = seg / leafSegs;
        if (seg > 0) {
          // Midpoint integration of constant-curvature circular arc (exact arc-length, zero kink)
          const fMid = (seg - 0.5) / leafSegs;
          const ang = startPitch - bendArc * fMid;
          arcR += Math.cos(ang) * ds;
          arcY += Math.sin(ang) * ds;
        }
        const px = hx * arcR;
        const py = arcY;
        const pz = hz * arcR;
        // C-infinity smooth lanceolate blade width (zero piecewise corner at base)
        const w = (0.72 + 0.28 * Math.sin(f * Math.PI)) * Math.pow(1.0 - f * 0.90, 0.46);
        tmpCol.copy(colBase).lerp(colMid, Math.min(f * 1.45, 1.0)).lerp(colTip, Math.max(0, (f - 0.42) / 0.58));
        rings.push({
          f, px, py, pz, w,
          r: tmpCol.r, g: tmpCol.g, b: tmpCol.b,
          u: side < 0 ? (seg < leafSegs ? 0.5 - f * 0.48 : 0.02) : (seg < leafSegs ? 0.5 + f * 0.48 : 0.98),
        });
      }
      unitPair.push({ side, wx, wy, wz, rings });
    }

    // Reuse the single canonical leaflet-pair group along the rachis spine (zero randomness)
    for (let i = 0; i < pairs; i++) {
      const t = 0.11 + (i / (pairs - 1)) * 0.88;
      const [rx, ry, rz] = rachisPos(t);
      const [, ty, tz] = rachisTangent(t);
      // Spine pitch rotation in YZ plane so the reused pair follows the arching rachis smoothly
      const env = Math.sin(Math.pow((t - 0.08) / 0.92, 0.72) * Math.PI);
      const len = 0.44 + env * 1.05;
      const halfW = 0.023 + env * 0.014;

      for (const tpl of unitPair) {
        const { side, wx, wy, wz, rings } = tpl;
        const vStart = positions.length / 3;
        // Rotate blade width vector by rachis YZ tangent (up = [0, tz, -ty], fwd = [0, ty, tz])
        const rwx = wx;
        const rwy = wy * tz + wz * ty;
        const rwz = -wy * ty + wz * tz;

        for (let seg = 0; seg <= leafSegs; seg++) {
          const rg = rings[seg];
          const lx = rg.px * len;
          const ly = rg.py * len;
          const lz = rg.pz * len;
          const px = rx + lx;
          const py = ry + ly * tz + lz * ty;
          const pz = rz - ly * ty + lz * tz;
          const w = rg.w * halfW;

          if (seg < leafSegs) {
            positions.push(
              px - rwx * w, py - rwy * w, pz - rwz * w,
              px + rwx * w, py + rwy * w, pz + rwz * w
            );
            uvs.push(rg.u, t,  rg.u, t);
            colors.push(rg.r, rg.g, rg.b,  rg.r, rg.g, rg.b);
          } else {
            positions.push(px, py, pz);
            uvs.push(rg.u, t);
            colors.push(rg.r * 1.08, rg.g * 1.08, rg.b * 1.08);
          }
        }

        // Mirrored upward winding on both sides (9 triangles per leaflet)
        for (let seg = 0; seg < leafSegs - 1; seg++) {
          const r0 = vStart + seg * 2, r1 = r0 + 2;
          if (side > 0) {
            indices.push(r0, r0 + 1, r1,  r0 + 1, r1 + 1, r1);
          } else {
            indices.push(r0, r1, r0 + 1,  r0 + 1, r1, r1 + 1);
          }
        }
        const rLast = vStart + (leafSegs - 1) * 2, tipV = rLast + 2;
        if (side > 0) {
          indices.push(rLast, rLast + 1, tipV);
        } else {
          indices.push(rLast, tipV, rLast + 1);
        }
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    return geo;
  }

  function buildTrunkGeometry(spec, groundY) {
    const h = spec.h;
    const curve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(spec.x, groundY - 0.3, spec.z),
      new THREE.Vector3(spec.x + spec.arcX * 0.20, groundY + h * 0.32, spec.z + spec.arcZ * 0.25),
      new THREE.Vector3(spec.x + spec.arcX * 0.58, groundY + h * 0.66, spec.z + spec.arcZ * 0.64),
      new THREE.Vector3(spec.x + spec.arcX,        groundY + h,        spec.z + spec.arcZ),
    ]);

    const lengthSegs = 28, radialSegs = 10;
    const points = curve.getPoints(lengthSegs);
    const tangents = points.map((_, i) => curve.getTangent(i / lengthSegs).normalize());
    const normals = [], binormals = [];
    const refUp = Math.abs(tangents[0].x) < 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 0, 1);
    normals[0] = new THREE.Vector3().crossVectors(tangents[0], refUp).normalize();
    binormals[0] = new THREE.Vector3().crossVectors(tangents[0], normals[0]).normalize();
    const rotAxis = new THREE.Vector3();
    for (let i = 1; i <= lengthSegs; i++) {
      normals[i] = normals[i - 1].clone();
      rotAxis.crossVectors(tangents[i - 1], tangents[i]);
      if (rotAxis.length() > 1e-5) {
        rotAxis.normalize();
        normals[i].applyAxisAngle(rotAxis, Math.acos(clamp(tangents[i - 1].dot(tangents[i]), -1, 1)));
      }
      normals[i].sub(tangents[i].clone().multiplyScalar(normals[i].dot(tangents[i]))).normalize();
      binormals[i] = new THREE.Vector3().crossVectors(tangents[i], normals[i]).normalize();
    }

    const baseR = spec.baseR, topR = spec.topR;
    const positions = [], uvs = [], indices = [];
    for (let i = 0; i <= lengthSegs; i++) {
      const t = i / lengthSegs;
      const p = points[i], n = normals[i], b = binormals[i];
      const r = THREE.MathUtils.lerp(baseR, topR, Math.pow(t, 0.72)) + Math.exp(-t * 14.0) * baseR * 0.65 + Math.sin(t * 58.0) * 0.008;
      for (let j = 0; j <= radialSegs; j++) {
        const u = j / radialSegs, th = u * Math.PI * 2;
        const cT = Math.cos(th), sT = Math.sin(th);
        positions.push(p.x + (n.x * cT + b.x * sT) * r, p.y + (n.y * cT + b.y * sT) * r, p.z + (n.z * cT + b.z * sT) * r);
        uvs.push(u, t * (h / 1.7));
      }
    }
    const stride = radialSegs + 1;
    for (let i = 0; i < lengthSegs; i++) {
      for (let j = 0; j < radialSegs; j++) {
        const a = i * stride + j, b = a + 1, c = a + stride, d = c + 1;
        indices.push(a, b, c, b, d, c);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    return { geo, topPoint: points[lengthSegs].clone(), topTangent: tangents[lengthSegs].clone() };
  }

  const PALM_SPECS = [
    { x: -6.55, z: 10.6, h: 6.2, arcX:  1.15, arcZ: -0.35, baseR: 0.24, topR: 0.11, frondScale: 0.85, count: isPhone ? 26 : 30, hero: true },
    { x:  6.55, z: 10.4, h: 6.3, arcX: -1.15, arcZ: -0.30, baseR: 0.24, topR: 0.11, frondScale: 0.85, count: isPhone ? 26 : 30, hero: true },
    { x: -12.6, z:  3.2, h: 4.1, arcX: 0.95, arcZ: 0.25, baseR: 0.23, topR: 0.11, frondScale: 0.80, count: isPhone ? 22 : 26, hero: false },
    { x: -10.6, z: -1.8, h: 5.1, arcX: 1.25, arcZ: 0.35, baseR: 0.25, topR: 0.12, frondScale: 0.82, count: isPhone ? 22 : 26, hero: false },
    { x:  -8.4, z: -6.4, h: 3.3, arcX: 0.72, arcZ: 0.30, baseR: 0.20, topR: 0.09, frondScale: 0.78, count: isPhone ? 20 : 24, hero: false },
    { x:  -6.4, z: -8.6, h: 4.5, arcX: 0.95, arcZ: 0.40, baseR: 0.23, topR: 0.11, frondScale: 0.80, count: isPhone ? 22 : 26, hero: false },
    { x:   6.6, z: -8.4, h: 4.5, arcX: -1.00, arcZ: 0.38, baseR: 0.23, topR: 0.11, frondScale: 0.80, count: isPhone ? 22 : 26, hero: false },
    { x:   8.8, z: -6.2, h: 3.5, arcX: -0.75, arcZ: 0.30, baseR: 0.20, topR: 0.09, frondScale: 0.78, count: isPhone ? 20 : 24, hero: false },
    { x:  10.8, z: -1.8, h: 4.9, arcX: -1.20, arcZ: 0.25, baseR: 0.25, topR: 0.12, frondScale: 0.82, count: isPhone ? 22 : 26, hero: false },
    { x:  12.4, z:  3.6, h: 4.2, arcX: -1.05, arcZ: -0.15, baseR: 0.23, topR: 0.11, frondScale: 0.80, count: isPhone ? 22 : 26, hero: false },
  ];

  const frondGeo = createFrondGeo();
  const frondMatrices = [];
  const dummy = new THREE.Object3D();
  const alignQuat = new THREE.Quaternion();
  const localQuat = new THREE.Quaternion();
  const euler = new THREE.Euler(0, 0, 0, 'YXZ');
  const GOLDEN_ANGLE = 2.39996323;

  const mergedPos = [], mergedNorm = [], mergedUv = [], mergedIdx = [];
  let vertOffset = 0;
  function appendGeo(geo, mat4) {
    const posAttr = geo.attributes.position;
    const normAttr = geo.attributes.normal;
    const uvAttr = geo.attributes.uv;
    const v = new THREE.Vector3();
    const n = new THREE.Vector3();
    const nMat = mat4 ? new THREE.Matrix3().getNormalMatrix(mat4) : null;
    for (let i = 0; i < posAttr.count; i++) {
      v.fromBufferAttribute(posAttr, i);
      n.fromBufferAttribute(normAttr, i);
      if (mat4) { v.applyMatrix4(mat4); n.applyMatrix3(nMat).normalize(); }
      mergedPos.push(v.x, v.y, v.z);
      mergedNorm.push(n.x, n.y, n.z);
      mergedUv.push(uvAttr ? uvAttr.getX(i) : 0, uvAttr ? uvAttr.getY(i) : 0);
    }
    const idx = geo.index;
    if (idx) {
      for (let i = 0; i < idx.count; i++) mergedIdx.push(idx.getX(i) + vertOffset);
    } else {
      for (let i = 0; i < posAttr.count; i++) mergedIdx.push(i + vertOffset);
    }
    vertOffset += posAttr.count;
  }

  const baseBulbGeo = new THREE.SphereGeometry(1.0, 8, 6);
  baseBulbGeo.scale(1.0, 1.45, 1.0);
  const bulbMat4 = new THREE.Matrix4();
  const bulbPos = new THREE.Vector3();
  const bulbScale = new THREE.Vector3();

  PALM_SPECS.forEach((spec, idx) => {
    const rng = createRng(4001 + idx * 977);
    // Guarantee every palm trunk is firmly rooted on dry sand well outside the water basin (sd >= 1.25m)
    let px = spec.x, pz = spec.z;
    for (let step = 0; step < 24 && (getBasinSignedDistance(px, pz) < 1.25 || getTerrainHeight(px, pz) < 0.16); step++) {
      const dx = px, dz = pz - 2.0;
      const d = Math.hypot(dx, dz) || 1.0;
      px += (dx / d) * 0.35;
      pz += (dz / d) * 0.35;
    }
    const safeSpec = { ...spec, x: px, z: pz };
    const groundY = getTerrainHeight(safeSpec.x, safeSpec.z);
    const { geo, topPoint, topTangent } = buildTrunkGeometry(safeSpec, groundY);
    appendGeo(geo, null);
    geo.dispose();

    alignQuat.setFromUnitVectors(new THREE.Vector3(0, 1, 0), topTangent);
    bulbPos.copy(topPoint).addScaledVector(topTangent, 0.08);
    bulbScale.setScalar(spec.topR * 2.05);
    bulbMat4.compose(bulbPos, alignQuat, bulbScale);
    appendGeo(baseBulbGeo, bulbMat4);

    const totalF = spec.count;
    const basePhase = idx * 0.6283185;
    for (let k = 0; k < totalF; k++) {
      const frac = k / (totalF - 1);
      const yaw = basePhase + k * GOLDEN_ANGLE;
      const pitch = THREE.MathUtils.lerp(-0.92, 0.34, frac);
      const yOff = THREE.MathUtils.lerp(0.30, -0.10, frac);

      euler.set(pitch, yaw, 0.0);
      localQuat.setFromEuler(euler);

      dummy.position.copy(topPoint).addScaledVector(topTangent, yOff);
      dummy.quaternion.copy(alignQuat).multiply(localQuat);
      dummy.scale.setScalar(spec.frondScale);
      dummy.updateMatrix();
      frondMatrices.push(dummy.matrix.clone());
    }
  });
  baseBulbGeo.dispose();

  const mergedTrunkGeo = new THREE.BufferGeometry();
  mergedTrunkGeo.setAttribute('position', new THREE.Float32BufferAttribute(mergedPos, 3));
  mergedTrunkGeo.setAttribute('normal', new THREE.Float32BufferAttribute(mergedNorm, 3));
  mergedTrunkGeo.setAttribute('uv', new THREE.Float32BufferAttribute(mergedUv, 2));
  mergedTrunkGeo.setIndex(mergedIdx);
  const mergedTrunks = new THREE.Mesh(mergedTrunkGeo, trunkMat);
  mergedTrunks.castShadow = true;
  mergedTrunks.receiveShadow = false;
  mergedTrunks.frustumCulled = false;
  mergedTrunks.matrixAutoUpdate = false;
  mergedTrunks.renderOrder = 0;
  mergedTrunks.updateMatrix();
  group.add(mergedTrunks);

  if (frondMatrices.length > 0) {
    const frondInst = new THREE.InstancedMesh(frondGeo, frondMaterial, frondMatrices.length);
    frondMatrices.forEach((m, i) => frondInst.setMatrixAt(i, m));
    frondInst.instanceMatrix.needsUpdate = true;
    frondInst.castShadow = true;
    frondInst.receiveShadow = false;
    frondInst.frustumCulled = false;
    frondInst.matrixAutoUpdate = false;
    frondInst.renderOrder = 2;
    frondInst.updateMatrix();
    group.add(frondInst);
  }
  const impostorUniformsList = [];

  return {
    group,
    windUniforms,
    impostorUniformsList,
    update: (time) => { windUniforms.uTime.value = time; },
  };
}

export { createPalmGrove };

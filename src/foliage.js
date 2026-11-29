import * as THREE from 'three';
import { SUN_DIRECTION, getTerrainHeight, getBasinSignedDistance, createRng } from './assets.js';

// =========================================================================
// 100% REAL 3D ART-DIRECTED OASIS UNDERSTORY BOTANY (ZERO CARDBOARDS!)
// Every bush, fern, agave, hibiscus blossom, and violet lavender spike is
// sculpted 3D instanced geometry with vertex-color shading, golden-hour
// backlit SSS, warm sand bounce, and gentle breeze sway.
// =========================================================================

function attachBotanicalSSS(mat, sunDirVec, sssHex, strength, windUniforms) {
  mat.customProgramCacheKey = () => 'oasis-3d-bot-sss-v65';
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uSunDir = { value: sunDirVec.clone() };
    shader.uniforms.uSssCol = { value: new THREE.Color(sssHex) };
    shader.uniforms.uSssAmt = { value: strength };
    shader.uniforms.uTime = windUniforms.uTime;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uTime;\nvarying vec3 vBotWorldPos;\nvarying vec3 vBotWorldNorm;\nvarying float vBotLocalY;')
      .replace('#include <begin_vertex>', /* glsl */ `
        #include <begin_vertex>
        vBotLocalY = clamp(position.y, 0.0, 1.8);
        vec3 instOrigin = vec3(0.0);
        #ifdef USE_INSTANCING
          instOrigin = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
        #else
          instOrigin = (modelMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
        #endif
        float bPhase = dot(instOrigin.xz, vec2(0.85, 0.65));
        float sway = smoothstep(0.06, 1.15, position.y);
        transformed.x += sin(uTime * 1.45 + bPhase) * 0.042 * sway;
        transformed.z += cos(uTime * 1.15 + bPhase * 1.3) * 0.032 * sway;
      `)
      .replace('#include <worldpos_vertex>', /* glsl */ `
        #include <worldpos_vertex>
        #ifdef USE_INSTANCING
          vBotWorldPos = (modelMatrix * instanceMatrix * vec4(transformed, 1.0)).xyz;
          vBotWorldNorm = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * objectNormal);
        #else
          vBotWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
          vBotWorldNorm = normalize(mat3(modelMatrix) * objectNormal);
        #endif
      `);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform vec3 uSunDir;\nuniform vec3 uSssCol;\nuniform float uSssAmt;\nvarying vec3 vBotWorldPos;\nvarying vec3 vBotWorldNorm;\nvarying float vBotLocalY;')
      .replace('#include <emissivemap_fragment>', /* glsl */ `
        #include <emissivemap_fragment>
        vec3 bV = normalize(cameraPosition - vBotWorldPos);
        vec3 bN = normalize(vBotWorldNorm) * (gl_FrontFacing ? 1.0 : -1.0);
        float hAO = mix(0.54, 1.0, smoothstep(0.02, 0.58, vBotLocalY));
        diffuseColor.rgb *= hAO;
        float wrapL = clamp(dot(bN, uSunDir) * 0.5 + 0.5, 0.0, 1.0);
        float backL = pow(clamp(dot(bV, -uSunDir), 0.0, 1.0), 2.1) * smoothstep(0.14, 0.92, wrapL);
        float rimL  = pow(1.0 - abs(dot(bN, bV)), 2.2) * smoothstep(0.24, 0.95, wrapL);
        float sandBounce = clamp(0.60 - bN.y * 0.40, 0.0, 1.0);
        // Warm golden-hour desert sand bounce + sunlit translucent rim (lifts shadows naturally)
        totalEmissiveRadiance += diffuseColor.rgb * vec3(0.46, 0.36, 0.20) * (0.30 + sandBounce * 0.42) * hAO;
        totalEmissiveRadiance += uSssCol * diffuseColor.rgb * (backL * 1.25 + rimL * 0.62) * uSssAmt * hAO;
      `)
      .replace('#include <lights_fragment_end>', /* glsl */ `
        #include <lights_fragment_end>
        reflectedLight.directSpecular *= 0.22;
        reflectedLight.indirectSpecular *= 0.22;
      `);
  };
}

// 1. Real 3D Broad-Leaf Tropical Oasis Shrub (18 V-folded arching 3D leaves in phyllotaxis dome)
function build3DBroadLeafShrubGeo() {
  const positions = [], colors = [], indices = [];
  const rng = createRng(11207);
  const colBase = new THREE.Color('#203814');
  const colMid  = new THREE.Color('#426b26');
  const colTip  = new THREE.Color('#86a43e');
  const tmp = new THREE.Color();
  const GOLDEN = 2.39996323;

  const leaves = 18;
  for (let l = 0; l < leaves; l++) {
    const frac = l / (leaves - 1);
    const yaw = l * GOLDEN + (rng() - 0.5) * 0.22;
    const pitch = THREE.MathUtils.lerp(1.12, 0.28, frac);
    const len = THREE.MathUtils.lerp(0.55, 0.96, frac) * (0.9 + rng() * 0.2);
    const maxW = 0.16 + frac * 0.09;
    const cY = Math.cos(yaw), sY = Math.sin(yaw);
    const baseY = 0.04 + (1.0 - frac) * 0.14;

    const v0 = positions.length / 3;
    const segs = 4;
    for (let s = 0; s <= segs; s++) {
      const f = s / segs;
      const d = f * len;
      const horiz = Math.cos(pitch) * d;
      const up = baseY + Math.sin(pitch) * d - Math.pow(f, 2.0) * 0.34 * len;
      const px = sY * horiz, py = up, pz = cY * horiz;
      const w = maxW * Math.sin(Math.pow(f, 0.72) * Math.PI);
      const fold = w * 0.26;
      tmp.copy(colBase).lerp(colMid, Math.min(f * 1.4, 1.0)).lerp(colTip, Math.max(0, (f - 0.48) / 0.52));
      const sv = 0.90 + rng() * 0.20;
      const cr = Math.min(1, tmp.r * sv), cg = Math.min(1, tmp.g * sv), cb = Math.min(1, tmp.b * sv);

      if (s < segs) {
        positions.push(
          px - cY * w, py + fold, pz + sY * w,
          px,          py - fold * 0.5, pz,
          px + cY * w, py + fold, pz - sY * w
        );
        colors.push(cr * 1.08, cg * 1.08, cb * 1.08, cr * 0.80, cg * 0.80, cb * 0.80, cr * 1.08, cg * 1.08, cb * 1.08);
      } else {
        positions.push(px, py, pz);
        colors.push(cr * 1.15, cg * 1.15, cb * 1.15);
      }
    }
    for (let s = 0; s < segs - 1; s++) {
      const r0 = v0 + s * 3, r1 = r0 + 3;
      indices.push(r0, r1, r0 + 1, r0 + 1, r1, r1 + 1, r0 + 1, r1 + 1, r0 + 2, r0 + 2, r1 + 1, r1 + 2);
    }
    const rL = v0 + (segs - 1) * 3, tipV = rL + 3;
    indices.push(rL, tipV, rL + 1, rL + 1, tipV, rL + 2);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

// 2. Real 3D Compact Sword-Fern Bush (9 arching pinnate 3D fronds with continuous 3D rachis stems)
function build3DCompactFernGeo() {
  const positions = [], colors = [], indices = [];
  const rng = createRng(22911);
  const colCore = new THREE.Color('#244014');
  const colMid  = new THREE.Color('#4e7828');
  const colTip  = new THREE.Color('#96b244');
  const tmp = new THREE.Color();

  const fronds = 9;
  for (let f = 0; f < fronds; f++) {
    const yaw = (f / fronds) * Math.PI * 2.0 + (rng() - 0.5) * 0.25;
    const elev = 0.24 + (f % 3) * 0.14;
    const fLen = 0.85 + (f % 2) * 0.24 + rng() * 0.16;
    const cY = Math.cos(yaw), sY = Math.sin(yaw);

    const pairs = 10;
    let prevRx = 0, prevRy = 0.02, prevRz = 0;
    for (let i = 0; i < pairs; i++) {
      const t = 0.10 + (i / (pairs - 1)) * 0.88;
      const d = t * fLen;
      const archY = Math.sin(t * Math.PI * 0.76) * (0.34 + elev * 0.40) - Math.pow(t, 2.2) * 0.16;
      const rx = sY * d, ry = Math.max(0.05, archY), rz = cY * d;
      // Continuous 3D rachis stem connecting every leaflet pair cleanly
      const sw = 0.014 * (1.0 - t * 0.55);
      const sv = positions.length / 3;
      positions.push(prevRx - cY * sw, prevRy, prevRz + sY * sw, prevRx + cY * sw, prevRy, prevRz - sY * sw, rx, ry, rz);
      for (let k = 0; k < 3; k++) colors.push(colCore.r * 1.1, colCore.g * 1.1, colCore.b * 1.1);
      indices.push(sv, sv + 1, sv + 2);
      prevRx = rx; prevRy = ry; prevRz = rz;

      const env = Math.sin(Math.pow(t, 0.75) * Math.PI);
      const pLen = 0.05 + env * 0.17;
      const pW = 0.022 + env * 0.016;

      for (const side of [-1, 1]) {
        const v0 = positions.length / 3;
        const ox = cY * side, oz = -sY * side;
        const fx = sY * 0.38, fz = cY * 0.38;
        const tx = rx + (ox + fx) * pLen, ty = ry - 0.012, tz = rz + (oz + fz) * pLen;
        tmp.copy(colCore).lerp(colMid, Math.min(t * 1.35, 1.0)).lerp(colTip, Math.max(0, (t - 0.48) / 0.52));
        const cr = tmp.r, cg = tmp.g, cb = tmp.b;

        positions.push(
          rx - sY * pW, ry, rz - cY * pW,
          rx + sY * pW, ry, rz + cY * pW,
          tx, ty, tz
        );
        colors.push(cr * 0.88, cg * 0.88, cb * 0.88, cr * 0.92, cg * 0.92, cb * 0.92, cr * 1.16, cg * 1.16, cb * 1.16);
        indices.push(v0, v0 + 2, v0 + 1);
      }
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

// 3. Real 3D Sculpted 5-Petal Hibiscus / Oasis Flower Cluster (5 cupped 3D blooms + golden stamens)
function build3DFlowerClusterGeo() {
  const positions = [], colors = [], indices = [];
  const rng = createRng(55103);

  const bloomOffsets = [
    [ 0.00, 0.44,  0.00, 0.145, 0.12, 0.0],
    [-0.19, 0.34,  0.14, 0.125, 0.38, 1.1],
    [ 0.20, 0.36,  0.10, 0.128, 0.35, 2.3],
    [-0.14, 0.30, -0.18, 0.118, 0.42, 3.8],
    [ 0.15, 0.32, -0.15, 0.120, 0.36, 5.1],
  ];

  const colInner = new THREE.Color('#6a3430');
  const colMid   = new THREE.Color('#e6d2c8');
  const colEdge  = new THREE.Color('#fff8f0');
  const colStam  = new THREE.Color('#ffd860');
  const colStem  = new THREE.Color('#3a5c22');

  for (const [bx, by, bz, r, tilt, yaw0] of bloomOffsets) {
    const sv = positions.length / 3;
    const sw = 0.011;
    positions.push(
      bx * 0.25 - sw, 0.02, bz * 0.25,
      bx * 0.25 + sw, 0.02, bz * 0.25,
      bx, by - 0.02, bz
    );
    colors.push(colStem.r, colStem.g, colStem.b, colStem.r, colStem.g, colStem.b, colStem.r * 1.2, colStem.g * 1.2, colStem.b * 1.2);
    indices.push(sv, sv + 1, sv + 2);

    const tiltDirX = Math.cos(yaw0), tiltDirZ = Math.sin(yaw0);
    const cT = Math.cos(tilt), sT = Math.sin(tilt);
    for (let p = 0; p < 5; p++) {
      const a = yaw0 + (p / 5) * Math.PI * 2.0 + (rng() - 0.5) * 0.12;
      const ca = Math.cos(a), sa = Math.sin(a);
      const pw = r * 0.56;
      const cupMidY = r * 0.24;
      const cupTipY = r * 0.36;

      const pts = [
        [0, 0, 0],
        [ca * r * 0.52 - sa * pw, cupMidY, sa * r * 0.52 + ca * pw],
        [ca * r * 0.52 + sa * pw, cupMidY, sa * r * 0.52 - ca * pw],
        [ca * r,                  cupTipY, sa * r],
      ];
      const v0 = positions.length / 3;
      for (let k = 0; k < 4; k++) {
        let [lx, ly, lz] = pts[k];
        const proj = lx * tiltDirX + lz * tiltDirZ;
        const ny = ly * cT - proj * sT;
        const nProj = ly * sT + proj * cT;
        lx += (nProj - proj) * tiltDirX;
        lz += (nProj - proj) * tiltDirZ;
        positions.push(bx + lx, by + ny, bz + lz);
      }
      colors.push(
        colInner.r, colInner.g, colInner.b,
        colMid.r,   colMid.g,   colMid.b,
        colMid.r,   colMid.g,   colMid.b,
        colEdge.r,  colEdge.g,  colEdge.b
      );
      indices.push(v0, v0 + 1, v0 + 3, v0, v0 + 3, v0 + 2);
    }

    const cv = positions.length / 3;
    const sr = r * 0.22;
    positions.push(
      bx - sr, by + 0.01, bz,
      bx + sr, by + 0.01, bz,
      bx,      by + 0.01, bz + sr,
      bx,      by + sr * 1.4, bz
    );
    for (let k = 0; k < 4; k++) colors.push(colStam.r, colStam.g, colStam.b);
    indices.push(cv, cv + 1, cv + 3, cv + 1, cv + 2, cv + 3, cv + 2, cv, cv + 3);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

// 4. Real 3D Arching Purple Lavender / Salvia Flower Spikes (3 curved stems + 3D whorled florets)
function build3DVioletSpikeGeo() {
  const positions = [], colors = [], indices = [];
  const rng = createRng(77219);
  const colStem = new THREE.Color('#34521c');
  const colDeep = new THREE.Color('#6b38c4');
  const colMid  = new THREE.Color('#9c68f0');
  const colTip  = new THREE.Color('#d2b0ff');
  const tmp = new THREE.Color();

  const stalks = 3;
  for (let st = 0; st < stalks; st++) {
    const yaw = (st / stalks) * Math.PI * 2.0 + 0.4 + (rng() - 0.5) * 0.35;
    const cY = Math.cos(yaw), sY = Math.sin(yaw);
    const height = 0.72 + (st % 2) * 0.18 + rng() * 0.14;
    const lean = 0.22 + rng() * 0.16;

    const segs = 5;
    let prevX = 0, prevY = 0, prevZ = 0;
    for (let s = 1; s <= segs; s++) {
      const f = s / segs;
      const nx = sY * lean * f * f;
      const ny = height * f;
      const nz = cY * lean * f * f;
      const sw = 0.010 * (1.0 - f * 0.5);
      const sv = positions.length / 3;
      positions.push(prevX - cY * sw, prevY, prevZ + sY * sw, prevX + cY * sw, prevY, prevZ - sY * sw, nx, ny, nz);
      for (let k = 0; k < 3; k++) colors.push(colStem.r, colStem.g, colStem.b);
      indices.push(sv, sv + 1, sv + 2);
      prevX = nx; prevY = ny; prevZ = nz;
    }

    const florets = 9;
    for (let i = 0; i < florets; i++) {
      const t = 0.32 + (i / (florets - 1)) * 0.66;
      const cx = sY * lean * t * t;
      const cy = height * t;
      const cz = cY * lean * t * t;
      const r = (0.055 - t * 0.024) * (0.9 + rng() * 0.25);
      tmp.copy(colDeep).lerp(colMid, t).lerp(colTip, Math.max(0, (t - 0.55) / 0.45));

      for (let p = 0; p < 3; p++) {
        const a = i * 2.1 + (p / 3) * Math.PI * 2.0;
        const ca = Math.cos(a), sa = Math.sin(a);
        const v0 = positions.length / 3;
        positions.push(
          cx, cy - r * 0.2, cz,
          cx + ca * r * 0.7 - sa * r * 0.45, cy + r * 0.35, cz + sa * r * 0.7 + ca * r * 0.45,
          cx + ca * r * 0.7 + sa * r * 0.45, cy + r * 0.35, cz + sa * r * 0.7 - ca * r * 0.45,
          cx + ca * r * 1.15,                cy + r * 0.75, cz + sa * r * 1.15
        );
        colors.push(
          tmp.r * 0.75, tmp.g * 0.75, tmp.b * 0.75,
          tmp.r,        tmp.g,        tmp.b,
          tmp.r,        tmp.g,        tmp.b,
          Math.min(1, tmp.r * 1.18), Math.min(1, tmp.g * 1.18), Math.min(1, tmp.b * 1.18)
        );
        indices.push(v0, v0 + 1, v0 + 3, v0, v0 + 3, v0 + 2);
      }
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

// 5. Real 3D Succulent Desert Agave Rosette (18 V-folded 3D blades)
function build3DAgaveGeo(blades = 18) {
  const positions = [], colors = [], indices = [];
  const aRng = createRng(44921);
  const colBase = new THREE.Color('#223d18');
  const colMid  = new THREE.Color('#3e662b');
  const colTip  = new THREE.Color('#88a648');
  const tmp = new THREE.Color();
  const GOLDEN = 2.39996323;

  for (let b = 0; b < blades; b++) {
    const frac = b / (blades - 1);
    const yaw = b * GOLDEN + (aRng() - 0.5) * 0.14;
    const pitch = THREE.MathUtils.lerp(1.18, 0.24, Math.pow(frac, 0.85));
    const len = THREE.MathUtils.lerp(0.75, 1.32, frac) * (0.9 + aRng() * 0.2);
    const maxW = 0.08 + frac * 0.042;
    const cY = Math.cos(yaw), sY = Math.sin(yaw);

    const vStart = positions.length / 3;
    const segs = 4;
    for (let s = 0; s <= segs; s++) {
      const f = s / segs;
      const d = f * len;
      const horiz = Math.cos(pitch) * d;
      const up = Math.sin(pitch) * d - Math.pow(f, 2.2) * 0.22 * len;
      const px = sY * horiz, py = up, pz = cY * horiz;
      const w = maxW * (f < 0.25 ? (0.65 + f * 1.4) : Math.pow(1.0 - (f - 0.25) / 0.75, 0.85));
      const vFold = w * 0.35;

      tmp.copy(colBase).lerp(colMid, Math.min(f * 1.3, 1.0)).lerp(colTip, Math.max(0, (f - 0.55) / 0.45));
      const cr = tmp.r, cg = tmp.g, cb = tmp.b;
      if (s < segs) {
        positions.push(
          px - cY * w, py + vFold, pz + sY * w,
          px,          py - vFold, pz,
          px + cY * w, py + vFold, pz - sY * w
        );
        colors.push(cr * 1.08, cg * 1.08, cb * 1.08, cr * 0.82, cg * 0.82, cb * 0.82, cr * 1.08, cg * 1.08, cb * 1.08);
      } else {
        positions.push(px, py, pz);
        colors.push(cr * 1.15, cg * 1.15, cb * 1.15);
      }
    }
    for (let s = 0; s < segs - 1; s++) {
      const r0 = vStart + s * 3, r1 = r0 + 3;
      indices.push(r0, r1, r0 + 1, r0 + 1, r1, r1 + 1, r0 + 1, r1 + 1, r0 + 2, r0 + 2, r1 + 1, r1 + 2);
    }
    const rL = vStart + (segs - 1) * 3, tipV = rL + 3;
    indices.push(rL, tipV, rL + 1, rL + 1, tipV, rL + 2);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

function createOasisFoliage(_realGeos, _renderer, sharedWindUniforms) {
  const group = new THREE.Group();
  const rng = createRng(88421);
  const windU = sharedWindUniforms || { uTime: { value: 0.0 } };

  const shrubGeo  = build3DBroadLeafShrubGeo();
  const fernGeo   = build3DCompactFernGeo();
  const flowerGeo = build3DFlowerClusterGeo();
  const violetGeo = build3DVioletSpikeGeo();
  const agaveGeo  = build3DAgaveGeo(18);

  const shrubMat = new THREE.MeshStandardMaterial({
    vertexColors: true, side: THREE.DoubleSide, roughness: 0.84, metalness: 0.0, envMapIntensity: 0.20,
  });
  const fernMat = new THREE.MeshStandardMaterial({
    vertexColors: true, side: THREE.DoubleSide, roughness: 0.86, metalness: 0.0, envMapIntensity: 0.18,
  });
  const agaveMat = new THREE.MeshStandardMaterial({
    vertexColors: true, side: THREE.DoubleSide, roughness: 0.82, metalness: 0.0, envMapIntensity: 0.20,
  });
  const flowerMat = new THREE.MeshStandardMaterial({
    vertexColors: true, side: THREE.DoubleSide, roughness: 0.78, metalness: 0.0, envMapIntensity: 0.20,
    emissive: new THREE.Color('#28100c'), emissiveIntensity: 0.14,
  });
  const violetMat = new THREE.MeshStandardMaterial({
    vertexColors: true, side: THREE.DoubleSide, roughness: 0.78, metalness: 0.0, envMapIntensity: 0.20,
    emissive: new THREE.Color('#200e3d'), emissiveIntensity: 0.16,
  });

  attachBotanicalSSS(shrubMat,  SUN_DIRECTION, '#d4d858', 0.50, windU);
  attachBotanicalSSS(fernMat,   SUN_DIRECTION, '#dce25e', 0.56, windU);
  attachBotanicalSSS(agaveMat,  SUN_DIRECTION, '#b8cc52', 0.42, windU);
  attachBotanicalSSS(flowerMat, SUN_DIRECTION, '#ffaa64', 0.65, windU);
  attachBotanicalSSS(violetMat, SUN_DIRECTION, '#d69eff', 0.55, windU);

  const shrubM = [], shrubC = [];
  const fernM  = [], fernC  = [];
  const agaveM = [], agaveC = [];
  const flwM   = [], flwC   = [];
  const violM  = [], violC  = [];
  const dummy = new THREE.Object3D();

  const FOLIAGE_TINTS = [
    new THREE.Color('#88aa58'),
    new THREE.Color('#9cbe64'),
    new THREE.Color('#749648'),
    new THREE.Color('#a8c46a'),
  ];
  const BLOOM_TINTS = [
    new THREE.Color('#f44830'),
    new THREE.Color('#ff7c2e'),
    new THREE.Color('#ea4e86'),
    new THREE.Color('#f66236'),
    new THREE.Color('#d83a44'),
  ];
  const VIOLET_TINTS = [
    new THREE.Color('#b68cff'),
    new THREE.Color('#9666f0'),
    new THREE.Color('#ca9eff'),
  ];

  function placeGardenCluster(x, z, scaleBoost, isFG) {
    const y = getTerrainHeight(x, z);
    if (isFG || rng() < 0.72) {
      dummy.position.set(x + (rng() - 0.5) * 0.70, y - 0.01, z + (rng() - 0.5) * 0.70);
      dummy.rotation.set((rng() - 0.5) * 0.14, rng() * Math.PI * 2, (rng() - 0.5) * 0.14);
      const sc = (isFG ? 1.10 + rng() * 0.34 : 0.92 + rng() * 0.32) * scaleBoost;
      dummy.scale.set(sc * 1.1, sc * 0.92, sc * 1.1);
      dummy.updateMatrix();
      shrubM.push(dummy.matrix.clone());
      shrubC.push(FOLIAGE_TINTS[Math.floor(rng() * FOLIAGE_TINTS.length)]);
    }
    if (isFG || rng() < 0.76) {
      dummy.position.set(x + (rng() - 0.5) * 0.75, y + 0.03, z + (rng() - 0.5) * 0.75);
      dummy.rotation.set((rng() - 0.5) * 0.14, rng() * Math.PI * 2, (rng() - 0.5) * 0.14);
      const sf = (isFG ? 1.18 + rng() * 0.38 : 0.98 + rng() * 0.34) * scaleBoost;
      dummy.scale.set(sf * 1.15, sf * 0.96, sf * 1.15);
      dummy.updateMatrix();
      fernM.push(dummy.matrix.clone());
      fernC.push(FOLIAGE_TINTS[Math.floor(rng() * 3)]);
    }
    const nFlw = isFG ? 3 : 2;
    for (let f = 0; f < nFlw; f++) {
      dummy.position.set(x + (rng() - 0.5) * 1.05, y + 0.16 + rng() * 0.32 * scaleBoost, z + (rng() - 0.5) * 1.05);
      dummy.rotation.set((rng() - 0.5) * 0.24, rng() * Math.PI * 2, (rng() - 0.5) * 0.24);
      dummy.scale.setScalar((isFG ? 0.96 + rng() * 0.36 : 0.82 + rng() * 0.34) * scaleBoost);
      dummy.updateMatrix();
      flwM.push(dummy.matrix.clone());
      flwC.push(BLOOM_TINTS[Math.floor(rng() * BLOOM_TINTS.length)]);
    }
    if (rng() < (isFG ? 0.86 : 0.62)) {
      const nv = isFG ? 2 : 1;
      for (let v = 0; v < nv; v++) {
        dummy.position.set(x + (rng() - 0.5) * 0.95, y + 0.14 + rng() * 0.26 * scaleBoost, z + (rng() - 0.5) * 0.95);
        dummy.rotation.set((rng() - 0.5) * 0.26, rng() * Math.PI * 2, (rng() - 0.5) * 0.26);
        dummy.scale.setScalar((0.92 + rng() * 0.36) * scaleBoost);
        dummy.updateMatrix();
        violM.push(dummy.matrix.clone());
        violC.push(VIOLET_TINTS[Math.floor(rng() * VIOLET_TINTS.length)]);
      }
    }
  }

  const leftArc  = Array.from({ length: 30 }, (_, i) => Math.PI * 0.54 + (i / 29) * Math.PI * 0.84);
  const rightArc = Array.from({ length: 30 }, (_, i) => -Math.PI * 0.38 + (i / 29) * Math.PI * 0.84);
  for (const list of [leftArc, rightArc]) {
    list.forEach((ang, ai) => {
      for (const rMul of (ai % 2 === 0 ? [0.97, 1.13] : [1.03])) {
        const x = Math.cos(ang) * 10.6 * rMul + (rng() - 0.5) * 0.65;
        const z = Math.sin(ang) * 8.5 * rMul + 2.0 + (rng() - 0.5) * 0.65;
        if (Math.abs(x) < 3.6 && z < -4.8) continue;
        if (Math.abs(x) < 3.8 && z > 9.5) continue;
        if (x > 6.4 && x < 12.2 && z > 1.0 && z < 6.8) continue;
        if (getBasinSignedDistance(x, z) < 0.05) continue;
        placeGardenCluster(x, z, 1.04 + rng() * 0.30, false);
      }
    });
  }

  const fgSpots = [
    [-6.4, 11.8, 1.16], [-5.2, 12.8, 1.18], [-4.6, 13.8, 1.06], [-6.2, 14.2, 1.18], [-7.4, 13.0, 1.20], [-8.0, 11.0, 1.12],
    [ 6.4, 11.8, 1.16], [ 5.2, 12.8, 1.18], [ 4.6, 13.8, 1.06], [ 6.2, 14.2, 1.18], [ 7.4, 13.0, 1.20], [ 8.0, 11.0, 1.12],
    [-7.8, 3.6, 0.96], [-7.4, 5.0, 0.92],
  ];
  fgSpots.forEach(([fx, fz, sc]) => placeGardenCluster(fx, fz, sc, true));

  const agaveSpots = [
    [2.75, 12.5, 1.56], [4.05, 11.6, 1.32], [5.1, 13.2, 1.10],
    [-3.15, 12.2, 1.28], [-4.4, 12.0, 1.15], [-6.8, 9.4, 1.05], [7.2, 9.6, 1.05],
  ];
  agaveSpots.forEach(([ax, az, asc], ai) => {
    dummy.position.set(ax, getTerrainHeight(ax, az) + 0.04, az);
    dummy.rotation.set(0.04, ai * 1.35, -0.03);
    dummy.scale.setScalar(asc);
    dummy.updateMatrix();
    agaveM.push(dummy.matrix.clone());
    agaveC.push(FOLIAGE_TINTS[ai % FOLIAGE_TINTS.length]);
  });

  [[-3.15, 12.2, 1.85], [-4.25, 11.7, 1.72], [-2.55, 13.1, 1.45]].forEach(([fx, fz, fsc], fi) => {
    dummy.position.set(fx, getTerrainHeight(fx, fz) + 0.16, fz);
    dummy.rotation.set(0.06, -0.5 + fi * 0.7, 0.03);
    dummy.scale.setScalar(fsc);
    dummy.updateMatrix();
    fernM.push(dummy.matrix.clone());
    fernC.push(new THREE.Color('#a4c45c'));
  });

  const leftVioletSpots = [
    [-4.6, 11.4, 1.22], [-3.8, 12.1, 1.16], [-5.2, 12.4, 1.26], [-4.2, 13.0, 1.14],
    [-5.6, 10.6, 1.18], [-3.3, 11.7, 1.04], [-4.9, 13.5, 1.18], [-6.1, 11.9, 1.22],
  ];
  leftVioletSpots.forEach(([vx, vz, vsc], vi) => {
    dummy.position.set(vx, getTerrainHeight(vx, vz) + 0.22, vz);
    dummy.rotation.set(0.08, vi * 1.15, 0.04);
    dummy.scale.setScalar(vsc);
    dummy.updateMatrix();
    violM.push(dummy.matrix.clone());
    violC.push(VIOLET_TINTS[vi % VIOLET_TINTS.length]);
  });

  function buildInstanced(geo, mat, matrices, colors) {
    const mesh = new THREE.InstancedMesh(geo, mat, matrices.length);
    matrices.forEach((m, i) => {
      mesh.setMatrixAt(i, m);
      mesh.setColorAt(i, colors[i]);
    });
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    return mesh;
  }

  group.add(buildInstanced(shrubGeo,  shrubMat,  shrubM, shrubC));
  group.add(buildInstanced(fernGeo,   fernMat,   fernM,  fernC));
  group.add(buildInstanced(agaveGeo,  agaveMat,  agaveM, agaveC));
  group.add(buildInstanced(flowerGeo, flowerMat, flwM,   flwC));
  group.add(buildInstanced(violetGeo, violetMat, violM,  violC));

  return { group, impostorUniformsList: [] };
}

export { createOasisFoliage };

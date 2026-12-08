import * as THREE from 'three';
import { SUN_DIRECTION, getTerrainHeight, getBasinSignedDistance, createRng } from './assets.js';

// =========================================================================
// 100% REAL 3D BOTANICAL OASIS UNDERSTORY (SINGLE-MESH MERGED GLSL3)
// Every bush, fern, agave, hibiscus cluster, and French lavender clump is
// sculpted 3D geometry grounded into the sand, baked into 1 static draw call
// with canopy-dome normals & interior-to-exterior canopy AO baked in vertices.
// =========================================================================

// Helper: push a 3D tapered 3-sided stem/branch segment (always visible from every angle)
function pushBranchSeg(positions, colors, indices, p0, p1, r0, r1, col0, col1) {
  const dx = p1[0] - p0[0], dy = p1[1] - p0[1], dz = p1[2] - p0[2];
  const len = Math.hypot(dx, dy, dz) || 1e-5;
  const tx = dx / len, ty = dy / len, tz = dz / len;
  let ux = Math.abs(ty) < 0.9 ? -tz : 1, uy = 0, uz = Math.abs(ty) < 0.9 ? tx : 0;
  const uLen = Math.hypot(ux, uy, uz) || 1;
  ux /= uLen; uy /= uLen; uz /= uLen;
  const vx = ty * uz - tz * uy, vy = tz * ux - tx * uz, vz = tx * uy - ty * ux;

  const base = positions.length / 3;
  const angs = [0, 2.0943951, 4.1887902];
  for (let i = 0; i < 3; i++) {
    const ca = Math.cos(angs[i]), sa = Math.sin(angs[i]);
    const nx = ux * ca + vx * sa, ny = uy * ca + vy * sa, nz = uz * ca + vz * sa;
    positions.push(p0[0] + nx * r0, p0[1] + ny * r0, p0[2] + nz * r0);
    colors.push(col0.r, col0.g, col0.b);
  }
  for (let i = 0; i < 3; i++) {
    const ca = Math.cos(angs[i]), sa = Math.sin(angs[i]);
    const nx = ux * ca + vx * sa, ny = uy * ca + vy * sa, nz = uz * ca + vz * sa;
    positions.push(p1[0] + nx * r1, p1[1] + ny * r1, p1[2] + nz * r1);
    colors.push(col1.r, col1.g, col1.b);
  }
  for (let i = 0; i < 3; i++) {
    const n = (i + 1) % 3;
    indices.push(base + i, base + 3 + i, base + n, base + n, base + 3 + i, base + 3 + n);
  }
}

// Helper: push a sculpted 3D ovate leaf (5 verts, 4 tris, V-folded along midrib & gently arched)
function pushOvateLeaf(positions, colors, indices, origin, yaw, pitch, roll, len, maxW, colBase, colTip) {
  const cY = Math.cos(yaw), sY = Math.sin(yaw);
  const cP = Math.cos(pitch), sP = Math.sin(pitch);
  const cR = Math.cos(roll), sR = Math.sin(roll);

  const fx = sY * cP, fy = sP, fz = cY * cP;
  const rx = cY, ry = 0, rz = -sY;
  const ux = -sY * sP, uy = cP, uz = -cY * sP;
  const r2x = rx * cR + ux * sR, r2y = ry * cR + uy * sR, r2z = rz * cR + uz * sR;
  const u2x = -rx * sR + ux * cR, u2y = -ry * sR + uy * cR, u2z = -rz * sR + uz * cR;

  const v0 = positions.length / 3;
  const midT = 0.44;
  const fold = maxW * 0.25;
  const archMid = len * 0.06;
  const archTip = -len * 0.14;

  const ox = origin[0], oy = origin[1], oz = origin[2];
  positions.push(ox, oy, oz);
  colors.push(colBase.r * 0.80, colBase.g * 0.80, colBase.b * 0.80);

  const mx = ox + fx * len * midT + u2x * archMid;
  const my = oy + fy * len * midT + u2y * archMid;
  const mz = oz + fz * len * midT + u2z * archMid;
  const mr = (colBase.r + colTip.r) * 0.5, mg = (colBase.g + colTip.g) * 0.5, mb = (colBase.b + colTip.b) * 0.5;
  positions.push(
    mx - r2x * maxW + u2x * fold, my - r2y * maxW + u2y * fold, mz - r2z * maxW + u2z * fold,
    mx - u2x * fold * 0.35,       my - u2y * fold * 0.35,       mz - u2z * fold * 0.35,
    mx + r2x * maxW + u2x * fold, my + r2y * maxW + u2y * fold, mz + r2z * maxW + u2z * fold
  );
  colors.push(
    mr * 1.06, mg * 1.06, mb * 1.06,
    mr * 0.88, mg * 0.88, mb * 0.88,
    mr * 1.06, mg * 1.06, mb * 1.06
  );

  positions.push(
    ox + fx * len + u2x * archTip,
    oy + fy * len + u2y * archTip,
    oz + fz * len + u2z * archTip
  );
  colors.push(colTip.r * 1.08, colTip.g * 1.08, colTip.b * 1.08);

  indices.push(
    v0, v0 + 1, v0 + 2,
    v0, v0 + 2, v0 + 3,
    v0 + 1, v0 + 4, v0 + 2,
    v0 + 2, v0 + 4, v0 + 3
  );
}

function build3DBroadLeafShrubGeo(isLowEnd = false) {
  const positions = [], colors = [], indices = [];
  const rng = createRng(11207);

  const colBarkBase = new THREE.Color('#3f2f20');
  const colBarkTip  = new THREE.Color('#5a4e2e');
  const colDeep     = new THREE.Color('#244418');
  const colMid      = new THREE.Color('#427026');
  const colOuter    = new THREE.Color('#669234');
  const colShoot    = new THREE.Color('#92b642');
  const tmpBase = new THREE.Color();
  const tmpTip  = new THREE.Color();
  const GOLDEN = 2.39996323;

  const skirtN = isLowEnd ? 7 : 10;
  for (let s = 0; s < skirtN; s++) {
    const syaw = (s / skirtN) * Math.PI * 2 + (rng() - 0.5) * 0.35;
    const rad = 0.10 + rng() * 0.14;
    pushOvateLeaf(
      positions, colors, indices,
      [Math.sin(syaw) * rad, 0.04 + rng() * 0.08, Math.cos(syaw) * rad],
      syaw, 0.06 + rng() * 0.24, (rng() - 0.5) * 0.45,
      0.26 + rng() * 0.10, 0.095 + rng() * 0.03, colDeep, colMid
    );
  }

  const branches = isLowEnd ? 5 : 6;
  for (let b = 0; b < branches; b++) {
    const isCenter = b === 0;
    const bYaw = isCenter ? rng() * Math.PI * 2 : ((b - 1) / (branches - 1)) * Math.PI * 2 + (rng() - 0.5) * 0.42;
    const spread = isCenter ? 0.14 : 0.42 + (b % 2) * 0.16 + rng() * 0.16;
    const height = isCenter ? 0.68 + rng() * 0.14 : 0.46 + (b % 3) * 0.10 + rng() * 0.12;
    const cY = Math.cos(bYaw), sY = Math.sin(bYaw);

    const pts = [
      [sY * 0.04, -0.16, cY * 0.04],
      [sY * spread * 0.36, height * 0.34, cY * spread * 0.36],
      [sY * spread * 0.74, height * 0.72, cY * spread * 0.74],
      [sY * spread * 1.02, height * 0.96, cY * spread * 1.02],
    ];
    const rads = [0.020, 0.014, 0.010, 0.005];
    for (let s = 0; s < 3; s++) {
      pushBranchSeg(positions, colors, indices, pts[s], pts[s + 1], rads[s], rads[s + 1], colBarkBase, colBarkTip);
    }

    const leavesOnBranch = isLowEnd ? 6 : 8;
    for (let l = 0; l < leavesOnBranch; l++) {
      const f = 0.24 + (l / (leavesOnBranch - 1)) * 0.76;
      const segF = f * 3.0;
      const si = Math.min(2, Math.floor(segF));
      const lt = segF - si;
      const ox = THREE.MathUtils.lerp(pts[si][0], pts[si + 1][0], lt);
      const oy = THREE.MathUtils.lerp(pts[si][1], pts[si + 1][1], lt);
      const oz = THREE.MathUtils.lerp(pts[si][2], pts[si + 1][2], lt);

      const leafYaw = bYaw + l * GOLDEN + (rng() - 0.5) * 0.45;
      const leafPitch = THREE.MathUtils.lerp(0.14, 0.58, f) + (rng() - 0.5) * 0.38;
      const leafRoll = (rng() - 0.5) * 0.55;
      const leafLen = (isLowEnd ? 1.18 : 1.0) * THREE.MathUtils.lerp(0.30, 0.20, f) * (0.85 + rng() * 0.32);
      const leafW   = leafLen * (0.35 + rng() * 0.12);

      const sunFactor = Math.min(1.0, Math.max(0.0, (oy / 0.72) * 0.6 + f * 0.4 + (rng() - 0.5) * 0.22));
      tmpBase.copy(colDeep).lerp(colMid, sunFactor);
      tmpTip.copy(colMid).lerp(colOuter, sunFactor).lerp(colShoot, Math.max(0, (sunFactor - 0.58) / 0.42));

      pushOvateLeaf(positions, colors, indices, [ox, oy, oz], leafYaw, leafPitch, leafRoll, leafLen, leafW, tmpBase, tmpTip);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

function build3DCompactFernGeo(isLowEnd = false) {
  const positions = [], colors = [], indices = [];
  const rng = createRng(22911);
  const colStem = new THREE.Color('#446b24');
  const colCore = new THREE.Color('#30581a');
  const colMid  = new THREE.Color('#5a8e2c');
  const colTip  = new THREE.Color('#a4c446');
  const tmp = new THREE.Color();

  const fronds = isLowEnd ? 7 : 9;
  for (let f = 0; f < fronds; f++) {
    const isInner = f < 4;
    const yaw = (isInner ? (f / 4) * Math.PI * 2 + 0.45 : ((f - 4) / 6) * Math.PI * 2) + (rng() - 0.5) * 0.28;
    const elev = isInner ? 0.62 + rng() * 0.14 : 0.30 + (f % 2) * 0.10 + rng() * 0.08;
    const fLen = (isInner ? 0.60 : 0.86) + rng() * 0.14;
    const droop = isInner ? 0.12 : 0.20;
    const cY = Math.cos(yaw), sY = Math.sin(yaw);

    const pairs = isLowEnd ? 9 : 12;
    let prevX = 0, prevY = -0.14, prevZ = 0;

    for (let i = 0; i < pairs; i++) {
      const t = 0.06 + (i / (pairs - 1)) * 0.92;
      const d = t * fLen;
      const archY = Math.sin(t * Math.PI * 0.74) * (0.28 + elev * 0.48) - Math.pow(t, 2.2) * droop;
      const rx = sY * d, ry = Math.max(0.02, archY), rz = cY * d;

      const sw0 = 0.013 * (1.0 - t * 0.55);
      const sw1 = 0.010 * (1.0 - t * 0.65);
      pushBranchSeg(positions, colors, indices, [prevX, prevY, prevZ], [rx, ry, rz], sw0, sw1, colStem, colMid);
      prevX = rx; prevY = ry; prevZ = rz;

      const env = Math.sin(Math.pow(t, 0.68) * Math.PI);
      const pLen = 0.048 + env * (isInner ? 0.125 : 0.165);
      const stepDist = (fLen * 0.92) / (pairs - 1);
      const pHalfW = Math.min(0.046, stepDist * 0.54) * (0.62 + env * 0.42);
      const vLift = pLen * 0.32;
      const bladeTwist = pHalfW * 0.48;

      const brightLift = isInner ? 1.12 : 1.02;
      tmp.copy(colCore).lerp(colMid, Math.min(t * 1.25, 1.0)).lerp(colTip, Math.max(0, (t - 0.40) / 0.60));
      const cr = Math.min(1, tmp.r * brightLift);
      const cg = Math.min(1, tmp.g * brightLift);
      const cb = Math.min(1, tmp.b * brightLift);

      for (const side of [-1, 1]) {
        const v0 = positions.length / 3;
        const ox = cY * side, oz = -sY * side;
        const fx = sY * 0.22, fz = cY * 0.22;
        const dx = ox + fx, dz = oz + fz;

        positions.push(
          rx - sY * pHalfW * 0.85, ry - bladeTwist * 0.35,            rz - cY * pHalfW * 0.85,
          rx + sY * pHalfW * 0.85, ry + bladeTwist * 0.55,            rz + cY * pHalfW * 0.85,
          rx + dx * pLen * 0.68 - sY * pHalfW * 0.65, ry + vLift * 0.80 - bladeTwist * 0.25, rz + dz * pLen * 0.68 - cY * pHalfW * 0.65,
          rx + dx * pLen,          ry + vLift * 0.45 + bladeTwist * 0.20, rz + dz * pLen
        );
        colors.push(
          cr * 0.84, cg * 0.84, cb * 0.84,
          cr * 0.90, cg * 0.90, cb * 0.90,
          cr * 1.06, cg * 1.06, cb * 1.06,
          cr * 1.15, cg * 1.15, cb * 1.15
        );
        indices.push(v0, v0 + 2, v0 + 1, v0 + 1, v0 + 2, v0 + 3);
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

function build3DFlowerClusterGeo() {
  const positions = [], colors = [], indices = [];
  const rng = createRng(55103);

  const bloomOffsets = [
    [ 0.00, 0.40,  0.00, 0.155, 0.20, 0.0],
    [-0.18, 0.31,  0.14, 0.135, 0.44, 1.3],
    [ 0.19, 0.33, -0.12, 0.138, 0.40, 3.6],
  ];

  const colInner = new THREE.Color('#641c18');
  const colMid   = new THREE.Color('#ecd8cc');
  const colEdge  = new THREE.Color('#fffaf4');
  const colStam  = new THREE.Color('#ffd84a');
  const colStem  = new THREE.Color('#3a5c20');
  const colLeafB = new THREE.Color('#284c18');
  const colLeafT = new THREE.Color('#548428');

  for (let l = 0; l < 6; l++) {
    const lyaw = (l / 6) * Math.PI * 2 + (rng() - 0.5) * 0.35;
    pushOvateLeaf(
      positions, colors, indices,
      [Math.sin(lyaw) * 0.05, 0.18 + (l % 2) * 0.05, Math.cos(lyaw) * 0.05],
      lyaw, 0.22 + rng() * 0.22, (rng() - 0.5) * 0.3,
      0.24 + rng() * 0.06, 0.095, colLeafB, colLeafT
    );
  }

  for (const [bx, by, bz, r, tilt, yaw0] of bloomOffsets) {
    pushBranchSeg(
      positions, colors, indices,
      [bx * 0.22, -0.16, bz * 0.22],
      [bx, by - 0.015, bz],
      0.014, 0.010, colStem, colStem
    );

    const tiltDirX = Math.cos(yaw0), tiltDirZ = Math.sin(yaw0);
    const cT = Math.cos(tilt), sT = Math.sin(tilt);

    const rotPt = (lx, ly, lz) => {
      const proj = lx * tiltDirX + lz * tiltDirZ;
      const ny = ly * cT - proj * sT;
      const nProj = ly * sT + proj * cT;
      return [bx + lx + (nProj - proj) * tiltDirX, by + ny, bz + lz + (nProj - proj) * tiltDirZ];
    };

    for (let p = 0; p < 5; p++) {
      const a = yaw0 + (p / 5) * Math.PI * 2.0 + (rng() - 0.5) * 0.08;
      const ca = Math.cos(a), sa = Math.sin(a);
      const pw = r * 0.68;
      const ruffle = (p % 2 === 0 ? 1 : -1) * r * 0.06;

      const pts = [
        [0, 0, 0],
        [ca * r * 0.62 - sa * pw * 0.82, r * 0.22 + ruffle, sa * r * 0.62 + ca * pw * 0.82],
        [ca * r * 0.62 + sa * pw * 0.82, r * 0.22 - ruffle, sa * r * 0.62 - ca * pw * 0.82],
        [ca * r * 0.98 - sa * pw * 0.44, r * 0.34 - ruffle * 0.5, sa * r * 0.98 + ca * pw * 0.44],
        [ca * r * 0.98 + sa * pw * 0.44, r * 0.34 + ruffle * 0.5, sa * r * 0.98 - ca * pw * 0.44],
      ];
      const v0 = positions.length / 3;
      for (let k = 0; k < 5; k++) {
        const rp = rotPt(pts[k][0], pts[k][1], pts[k][2]);
        positions.push(rp[0], rp[1], rp[2]);
      }
      colors.push(
        colInner.r, colInner.g, colInner.b,
        colMid.r,   colMid.g,   colMid.b,
        colMid.r,   colMid.g,   colMid.b,
        colEdge.r,  colEdge.g,  colEdge.b,
        colEdge.r,  colEdge.g,  colEdge.b
      );
      indices.push(
        v0, v0 + 1, v0 + 3,
        v0, v0 + 3, v0 + 4,
        v0, v0 + 4, v0 + 2
      );
    }

    const sBase = rotPt(0, 0.01, 0);
    const sTip  = rotPt(0, r * 0.82, 0);
    pushBranchSeg(positions, colors, indices, sBase, sTip, r * 0.07, r * 0.13, colMid, colStam);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

function build3DVioletSpikeGeo() {
  const positions = [], colors = [], indices = [];
  const rng = createRng(77219);

  const colSageB = new THREE.Color('#425e3e');
  const colSageT = new THREE.Color('#7a966e');
  const colDeep  = new THREE.Color('#6030b2');
  const colMid   = new THREE.Color('#8c54ea');
  const colCrown = new THREE.Color('#cca0ff');

  for (let l = 0; l < 8; l++) {
    const lyaw = (l / 8) * Math.PI * 2 + (rng() - 0.5) * 0.3;
    pushOvateLeaf(
      positions, colors, indices,
      [Math.sin(lyaw) * 0.03, -0.04, Math.cos(lyaw) * 0.03],
      lyaw, 0.65 + rng() * 0.35, 0,
      0.24 + rng() * 0.08, 0.026, colSageB, colSageT
    );
  }

  const stalks = 5;
  for (let st = 0; st < stalks; st++) {
    const yaw = (st / stalks) * Math.PI * 2.0 + 0.3 + (rng() - 0.5) * 0.35;
    const cY = Math.cos(yaw), sY = Math.sin(yaw);
    const height = 0.56 + (st % 2) * 0.14 + rng() * 0.10;
    const lean = 0.16 + rng() * 0.12;

    const p0 = [sY * 0.02, -0.14, cY * 0.02];
    const p1 = [sY * lean * 0.35, height * 0.36, cY * lean * 0.35];
    const p2 = [sY * lean * 0.78, height * 0.66, cY * lean * 0.78];
    const p3 = [sY * lean * 1.02, height * 0.94, cY * lean * 1.02];

    pushBranchSeg(positions, colors, indices, p0, p1, 0.013, 0.011, colSageB, colSageT);
    pushBranchSeg(positions, colors, indices, p1, p2, 0.011, 0.009, colSageT, colSageT);

    const hMid = [(p2[0] + p3[0]) * 0.5, (p2[1] + p3[1]) * 0.5, (p2[2] + p3[2]) * 0.5];
    pushBranchSeg(positions, colors, indices, p2, hMid, 0.026, 0.036, colDeep, colMid);
    pushBranchSeg(positions, colors, indices, hMid, p3, 0.036, 0.018, colMid, colCrown);

    for (let b = 0; b < 3; b++) {
      const ba = yaw + (b / 3) * Math.PI * 2.0 + rng() * 0.4;
      pushOvateLeaf(
        positions, colors, indices,
        p3, ba, 1.05 + rng() * 0.25, 0,
        0.095 + rng() * 0.025, 0.024, colMid, colCrown
      );
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

function build3DAgaveGeo(blades = 22, segs = 4) {
  const positions = [], colors = [], indices = [];
  const aRng = createRng(44921);
  const colBase  = new THREE.Color('#32543a');
  const colMid   = new THREE.Color('#60886a');
  const colOuter = new THREE.Color('#92b692');
  const colSpine = new THREE.Color('#442e20');
  const tmp = new THREE.Color();
  const GOLDEN = 2.39996323;

  for (let b = 0; b < blades; b++) {
    const frac = b / (blades - 1);
    const yaw = b * GOLDEN + (aRng() - 0.5) * 0.12;
    const pitch = THREE.MathUtils.lerp(1.26, 0.24, Math.pow(frac, 0.82));
    const len = THREE.MathUtils.lerp(0.68, 1.24, frac) * (0.92 + aRng() * 0.16);
    const maxW = 0.078 + frac * 0.044;
    const cY = Math.cos(yaw), sY = Math.sin(yaw);

    const vStart = positions.length / 3;
    for (let s = 0; s <= segs; s++) {
      const f = s / segs;
      const d = f * len;
      const horiz = Math.cos(pitch) * d;
      const up = -0.12 + Math.sin(pitch) * d - Math.pow(f, 2.15) * 0.18 * len;
      const px = sY * horiz, py = up, pz = cY * horiz;
      const w = maxW * (f < 0.28 ? (0.68 + f * 1.15) : Math.pow(1.0 - (f - 0.28) / 0.72, 0.82));
      const vFold = w * 0.44;

      tmp.copy(colBase).lerp(colMid, Math.min(f * 1.35, 1.0)).lerp(colOuter, Math.max(0, (f - 0.42) / 0.58));
      if (s === segs) tmp.lerp(colSpine, 0.52);
      const cr = tmp.r, cg = tmp.g, cb = tmp.b;

      if (s < segs) {
        positions.push(
          px - cY * w, py + vFold,        pz + sY * w,
          px,          py - vFold * 0.85, pz,
          px + cY * w, py + vFold,        pz - sY * w
        );
        colors.push(
          cr * 1.08, cg * 1.08, cb * 1.08,
          cr * 0.84, cg * 0.84, cb * 0.84,
          cr * 1.08, cg * 1.08, cb * 1.08
        );
      } else {
        positions.push(px, py, pz);
        colors.push(cr, cg, cb);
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

function createOasisFoliage(_realGeos, _renderer, sharedWindUniforms, isLowEnd = false) {
  const group = new THREE.Group();
  const rng = createRng(88421);
  const windU = sharedWindUniforms || { uTime: { value: 0.0 } };

  const shrubGeo  = build3DBroadLeafShrubGeo(isLowEnd);
  const fernGeo   = build3DCompactFernGeo(isLowEnd);
  const flowerGeo = build3DFlowerClusterGeo();
  const violetGeo = build3DVioletSpikeGeo();
  const agaveGeo  = build3DAgaveGeo(isLowEnd ? 16 : 20, isLowEnd ? 3 : 4);

  const shrubM = [], shrubC = [];
  const fernM  = [], fernC  = [];
  const agaveM = [], agaveC = [];
  const flwM   = [], flwC   = [];
  const violM  = [], violC  = [];
  const dummy = new THREE.Object3D();

  const FOLIAGE_TINTS = [
    new THREE.Color('#92b262'),
    new THREE.Color('#a4c66c'),
    new THREE.Color('#80a252'),
    new THREE.Color('#b0cc74'),
  ];
  const AGAVE_TINTS = [
    new THREE.Color('#9ec0a4'),
    new THREE.Color('#92b69a'),
    new THREE.Color('#aac8ac'),
  ];
  const BLOOM_TINTS = [
    new THREE.Color('#f64c32'),
    new THREE.Color('#ff8030'),
    new THREE.Color('#ee5288'),
    new THREE.Color('#f86638'),
    new THREE.Color('#de3e48'),
  ];
  const VIOLET_TINTS = [
    new THREE.Color('#b890ff'),
    new THREE.Color('#9c70f2'),
    new THREE.Color('#cca2ff'),
  ];

  function placeGardenCluster(x, z, scaleBoost, isFG) {
    if (isFG || rng() < 0.78) {
      const sx = x + (rng() - 0.5) * 0.65;
      const sz = z + (rng() - 0.5) * 0.65;
      dummy.position.set(sx, getTerrainHeight(sx, sz) - 0.02, sz);
      dummy.rotation.set((rng() - 0.5) * 0.12, rng() * Math.PI * 2, (rng() - 0.5) * 0.12);
      const sc = (isFG ? 1.15 + rng() * 0.34 : 0.96 + rng() * 0.32) * scaleBoost;
      dummy.scale.set(sc * (1.05 + rng() * 0.18), sc * (0.88 + rng() * 0.22), sc * (1.05 + rng() * 0.18));
      dummy.updateMatrix();
      shrubM.push(dummy.matrix.clone());
      shrubC.push(FOLIAGE_TINTS[Math.floor(rng() * FOLIAGE_TINTS.length)]);
    }
    if (isFG || rng() < 0.72) {
      const fx = x + (rng() - 0.5) * 0.72;
      const fz = z + (rng() - 0.5) * 0.72;
      dummy.position.set(fx, getTerrainHeight(fx, fz) - 0.01, fz);
      dummy.rotation.set((rng() - 0.5) * 0.10, rng() * Math.PI * 2, (rng() - 0.5) * 0.10);
      const sf = (isFG ? 1.12 + rng() * 0.32 : 0.94 + rng() * 0.28) * scaleBoost;
      dummy.scale.set(sf * 1.08, sf * 0.94, sf * 1.08);
      dummy.updateMatrix();
      fernM.push(dummy.matrix.clone());
      fernC.push(FOLIAGE_TINTS[Math.floor(rng() * 3)]);
    }
    const nFlw = isFG ? 3 : 2;
    for (let f = 0; f < nFlw; f++) {
      const bx = x + (rng() - 0.5) * 0.96;
      const bz = z + (rng() - 0.5) * 0.96;
      dummy.position.set(bx, getTerrainHeight(bx, bz) + 0.18 + rng() * 0.24 * scaleBoost, bz);
      dummy.rotation.set((rng() - 0.5) * 0.22, rng() * Math.PI * 2, (rng() - 0.5) * 0.22);
      dummy.scale.setScalar((isFG ? 1.06 + rng() * 0.34 : 0.92 + rng() * 0.32) * scaleBoost);
      dummy.updateMatrix();
      flwM.push(dummy.matrix.clone());
      flwC.push(BLOOM_TINTS[Math.floor(rng() * BLOOM_TINTS.length)]);
    }
    if (rng() < (isFG ? 0.86 : 0.62)) {
      const nv = isFG ? 2 : 1;
      for (let v = 0; v < nv; v++) {
        const vx = x + (rng() - 0.5) * 0.88;
        const vz = z + (rng() - 0.5) * 0.88;
        dummy.position.set(vx, getTerrainHeight(vx, vz) + 0.05 + rng() * 0.14 * scaleBoost, vz);
        dummy.rotation.set((rng() - 0.5) * 0.18, rng() * Math.PI * 2, (rng() - 0.5) * 0.18);
        dummy.scale.setScalar((0.96 + rng() * 0.34) * scaleBoost);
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
    [2.75, 12.5, 1.48], [4.05, 11.6, 1.26], [5.1, 13.2, 1.08],
    [-3.15, 12.2, 1.24], [-4.4, 12.0, 1.14], [-6.8, 9.4, 1.05], [7.2, 9.6, 1.05],
  ];
  agaveSpots.forEach(([ax, az, asc], ai) => {
    dummy.position.set(ax, getTerrainHeight(ax, az) + 0.02, az);
    dummy.rotation.set(0.03, ai * 1.35, -0.02);
    dummy.scale.setScalar(asc);
    dummy.updateMatrix();
    agaveM.push(dummy.matrix.clone());
    agaveC.push(AGAVE_TINTS[ai % AGAVE_TINTS.length]);
  });

  [[-3.15, 12.2, 1.54], [-4.25, 11.7, 1.48], [-2.55, 13.1, 1.28]].forEach(([fx, fz, fsc], fi) => {
    dummy.position.set(fx, getTerrainHeight(fx, fz) + 0.02, fz);
    dummy.rotation.set(0.04, -0.5 + fi * 0.7, 0.02);
    dummy.scale.setScalar(fsc);
    dummy.updateMatrix();
    fernM.push(dummy.matrix.clone());
    fernC.push(new THREE.Color('#a8c85e'));
  });

  const leftVioletSpots = [
    [-4.6, 11.4, 1.18], [-3.8, 12.1, 1.12], [-5.2, 12.4, 1.22], [-4.2, 13.0, 1.10],
    [-5.6, 10.6, 1.14], [-3.3, 11.7, 1.02], [-4.9, 13.5, 1.14], [-6.1, 11.9, 1.18],
  ];
  leftVioletSpots.forEach(([vx, vz, vsc], vi) => {
    dummy.position.set(vx, getTerrainHeight(vx, vz) + 0.05, vz);
    dummy.rotation.set(0.05, vi * 1.15, 0.03);
    dummy.scale.setScalar(vsc);
    dummy.updateMatrix();
    violM.push(dummy.matrix.clone());
    violC.push(VIOLET_TINTS[vi % VIOLET_TINTS.length]);
  });

  // Merge all 5 foliage types into ONE single static BufferGeometry mesh (5 draw calls -> 1 draw call!)
  const batches = [
    { geo: shrubGeo,  matrices: shrubM, colors: shrubC, canopyBlend: 0.36, emissiveLift: [0.0, 0.0, 0.0] },
    { geo: fernGeo,   matrices: fernM,  colors: fernC,  canopyBlend: 0.26, emissiveLift: [0.0, 0.0, 0.0] },
    { geo: agaveGeo,  matrices: agaveM, colors: agaveC, canopyBlend: 0.18, emissiveLift: [0.0, 0.0, 0.0] },
    { geo: flowerGeo, matrices: flwM,   colors: flwC,   canopyBlend: 0.24, emissiveLift: [0.08, 0.03, 0.02] },
    { geo: violetGeo, matrices: violM,  colors: violC,  canopyBlend: 0.26, emissiveLift: [0.05, 0.02, 0.09] },
  ];

  let totalVerts = 0, totalIdx = 0;
  for (const b of batches) {
    totalVerts += b.geo.attributes.position.count * b.matrices.length;
    totalIdx += (b.geo.index ? b.geo.index.count : b.geo.attributes.position.count) * b.matrices.length;
  }
  const mPos = new Float32Array(totalVerts * 3);
  const mNorm = new Float32Array(totalVerts * 3);
  const mCol = new Float32Array(totalVerts * 3);
  const mSway = new Float32Array(totalVerts);
  const mIdx = totalVerts > 65535 ? new Uint32Array(totalIdx) : new Uint16Array(totalIdx);

  const vP = new THREE.Vector3(), vN = new THREE.Vector3(), vCan = new THREE.Vector3();
  const nMat = new THREE.Matrix3();
  let vCursor = 0, iCursor = 0;

  for (const b of batches) {
    const posA = b.geo.attributes.position;
    const normA = b.geo.attributes.normal;
    const colA = b.geo.attributes.color;
    const idxA = b.geo.index;
    const vCount = posA.count;
    const iCount = idxA ? idxA.count : vCount;
    for (let mi = 0; mi < b.matrices.length; mi++) {
      const mat4 = b.matrices[mi];
      const tint = b.colors[mi];
      nMat.getNormalMatrix(mat4);
      const baseV = vCursor;
      for (let vi = 0; vi < vCount; vi++) {
        const lx = posA.getX(vi), ly = posA.getY(vi), lz = posA.getZ(vi);
        const rad = Math.hypot(lx, ly - 0.14, lz);
        const radT = Math.min(1, Math.max(0, (rad - 0.08) / 0.48));
        const radAO = 0.66 + 0.34 * (radT * radT * (3 - 2 * radT));
        const hT = Math.min(1, Math.max(0, (ly + 0.02) / 0.44));
        const hAO = 0.62 + 0.38 * (hT * hT * (3 - 2 * hT));
        const canopyAO = hAO * 0.40 + (Math.min(hAO, radAO) * 0.40 + radAO * 0.60) * 0.60;

        vP.set(lx, ly, lz).applyMatrix4(mat4);
        vCan.set(lx, ly - 0.16, lz + 0.0001).normalize();
        vN.set(normA.getX(vi), normA.getY(vi), normA.getZ(vi)).lerp(vCan, b.canopyBlend).normalize().applyMatrix3(nMat).normalize();

        const o3 = vCursor * 3;
        mPos[o3] = vP.x; mPos[o3 + 1] = vP.y; mPos[o3 + 2] = vP.z;
        mNorm[o3] = vN.x; mNorm[o3 + 1] = vN.y; mNorm[o3 + 2] = vN.z;
        mCol[o3]     = Math.min(1.2, colA.getX(vi) * tint.r * canopyAO + b.emissiveLift[0]);
        mCol[o3 + 1] = Math.min(1.2, colA.getY(vi) * tint.g * canopyAO + b.emissiveLift[1]);
        mCol[o3 + 2] = Math.min(1.2, colA.getZ(vi) * tint.b * canopyAO + b.emissiveLift[2]);
        const swT = Math.min(1, Math.max(0, (Math.max(0, ly) - 0.04) / 1.01));
        mSway[vCursor] = swT * swT * (3 - 2 * swT);
        vCursor++;
      }
      if (idxA) {
        for (let ii = 0; ii < iCount; ii++) mIdx[iCursor++] = baseV + idxA.getX(ii);
      } else {
        for (let ii = 0; ii < iCount; ii++) mIdx[iCursor++] = baseV + ii;
      }
    }
    b.geo.dispose();
  }

  const mergedGeo = new THREE.BufferGeometry();
  mergedGeo.setAttribute('position', new THREE.BufferAttribute(mPos, 3));
  mergedGeo.setAttribute('normal', new THREE.BufferAttribute(mNorm, 3));
  mergedGeo.setAttribute('color', new THREE.BufferAttribute(mCol, 3));
  mergedGeo.setAttribute('aSway', new THREE.BufferAttribute(mSway, 1));
  mergedGeo.setIndex(new THREE.BufferAttribute(mIdx, 1));

  const mergedMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    side: THREE.DoubleSide,
    vertexColors: true,
    toneMapped: false,
    uniforms: {
      uSunDir: { value: SUN_DIRECTION.clone() },
      uTime: windU.uTime,
      uExposure: { value: 1.06 },
    },
    vertexShader: /* glsl */ `
      in float aSway;
      uniform float uTime;
      out vec3 vColor;
      out vec3 vWPos;
      out vec3 vWNorm;
      void main() {
        vColor = color;
        vec3 p = position;
        float bPhase = dot(p.xz, vec2(0.85, 0.65));
        p.x += sin(uTime * 1.42 + bPhase) * 0.032 * aSway;
        p.z += cos(uTime * 1.12 + bPhase * 1.3) * 0.022 * aSway;
        vWPos = p;
        vWNorm = normal;
        gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      precision mediump float;
      uniform vec3 uSunDir;
      uniform float uExposure;
      in vec3 vColor;
      in vec3 vWPos;
      in vec3 vWNorm;
      out vec4 fragColor;
      void main() {
        vec3 bV = normalize(cameraPosition - vWPos);
        vec3 bN = normalize(vWNorm) * (gl_FrontFacing ? 1.0 : -1.0);
        vec3 hemi = mix(vec3(0.55, 0.34, 0.17), vec3(0.66, 0.50, 0.66), bN.y * 0.5 + 0.5) * 0.95;
        float ndl = max(dot(bN, uSunDir), 0.0);
        vec3 direct = vec3(1.0, 0.74, 0.42) * ndl * 1.55;
        float backL = max(dot(bV, -uSunDir), 0.0);
        backL *= backL;
        float sandBounce = clamp(0.62 - bN.y * 0.40, 0.0, 1.0);
        vec3 col = vColor * (hemi + direct + vec3(0.42, 0.32, 0.18) * (0.26 + sandBounce * 0.38) + vec3(0.84, 0.80, 0.34) * backL * 0.65);
        col *= uExposure * 0.88;
        col = clamp((col * (2.51 * col + 0.03)) / (col * (2.43 * col + 0.59) + 0.14), 0.0, 1.0);
        fragColor = vec4(sqrt(col), 1.0);
      }
    `,
  });

  const mergedMesh = new THREE.Mesh(mergedGeo, mergedMat);
  mergedMesh.castShadow = false;
  mergedMesh.receiveShadow = false;
  mergedMesh.frustumCulled = false;
  mergedMesh.matrixAutoUpdate = false;
  mergedMesh.updateMatrix();
  group.add(mergedMesh);

  return { group, impostorUniformsList: [] };
}

export { createOasisFoliage };

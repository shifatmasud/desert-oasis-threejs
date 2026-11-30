import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { motion, AnimatePresence } from 'framer-motion';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { WATER_LEVEL, SUN_DIRECTION, clamp, createRng } from './assets.js';
import { createSkyDome, createDesertTerrain, createOasisWater } from './world.js';
import { createPalmGrove } from './palms.js';
import { createOasisFoliage } from './foliage.js';

const CAMERA_PRESETS = {
  reference: { label: '1:1 Reference', pos: [0, 3.85, 18.6], target: [0, 0.65, -4.5] },
  lagoon:    { label: 'Lagoon Skim',   pos: [-2.2, 1.5, 12.2], target: [1.5, 0.9, -12.0] },
  canopy:    { label: 'Canopy Up',     pos: [-3.5, 2.2, 14.2], target: [-6.8, 6.2, 9.5] },
  dunes:     { label: 'Dune Crest',    pos: [0.0, 9.2, 25.0], target: [0.0, 1.2, -16.0] },
};

function createOasisAudioEngine() {
  let ctx = null, masterGain = null, windGain = null, windFilter = null, frondGain = null, frondFilter = null, waterGain = null, delayNode = null;
  let enabled = false, initialized = false, lastDropMs = 0;
  const PENTATONIC = [587.33, 659.25, 739.99, 880.0, 987.77, 1174.66];

  function makeNoiseBuffer(audioCtx, pink) {
    const len = audioCtx.sampleRate * 3;
    const buf = audioCtx.createBuffer(1, len, audioCtx.sampleRate);
    const data = buf.getChannelData(0);
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    for (let i = 0; i < len; i++) {
      const white = Math.random() * 2 - 1;
      if (pink) {
        b0 = 0.99886 * b0 + white * 0.0555179;
        b1 = 0.99332 * b1 + white * 0.0750759;
        b2 = 0.96900 * b2 + white * 0.1538520;
        b3 = 0.86650 * b3 + white * 0.3104856;
        b4 = 0.55000 * b4 + white * 0.5329522;
        b5 = -0.7616 * b5 - white * 0.0168980;
        data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.045;
        b6 = white * 0.115926;
      } else {
        data[i] = white * 0.18;
      }
    }
    return buf;
  }

  function init() {
    if (initialized) return true;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return false;
      ctx = new AC();
      masterGain = ctx.createGain();
      masterGain.gain.value = 0.0;
      masterGain.connect(ctx.destination);

      const pinkBuf = makeNoiseBuffer(ctx, true);
      const whiteBuf = makeNoiseBuffer(ctx, false);

      const windSrc = ctx.createBufferSource();
      windSrc.buffer = pinkBuf; windSrc.loop = true;
      windFilter = ctx.createBiquadFilter(); windFilter.type = 'bandpass'; windFilter.frequency.value = 340; windFilter.Q.value = 0.85;
      windGain = ctx.createGain(); windGain.gain.value = 0.24;
      const windLfo = ctx.createOscillator(); windLfo.frequency.value = 0.13;
      const windLfoGain = ctx.createGain(); windLfoGain.gain.value = 95;
      windLfo.connect(windLfoGain); windLfoGain.connect(windFilter.frequency);
      windSrc.connect(windFilter); windFilter.connect(windGain); windGain.connect(masterGain);
      windSrc.start(); windLfo.start();

      const frondSrc = ctx.createBufferSource();
      frondSrc.buffer = whiteBuf; frondSrc.loop = true;
      frondFilter = ctx.createBiquadFilter(); frondFilter.type = 'bandpass'; frondFilter.frequency.value = 1650; frondFilter.Q.value = 2.1;
      frondGain = ctx.createGain(); frondGain.gain.value = 0.045;
      const frondLfo = ctx.createOscillator(); frondLfo.frequency.value = 0.26;
      const frondLfoGain = ctx.createGain(); frondLfoGain.gain.value = 0.022;
      frondLfo.connect(frondLfoGain); frondLfoGain.connect(frondGain.gain);
      frondSrc.connect(frondFilter); frondFilter.connect(frondGain); frondGain.connect(masterGain);
      frondSrc.start(); frondLfo.start();

      const waterSrc = ctx.createBufferSource();
      waterSrc.buffer = pinkBuf; waterSrc.loop = true;
      const waterFilter = ctx.createBiquadFilter(); waterFilter.type = 'lowpass'; waterFilter.frequency.value = 230;
      waterGain = ctx.createGain(); waterGain.gain.value = 0.18;
      const waterLfo = ctx.createOscillator(); waterLfo.frequency.value = 0.22;
      const waterLfoGain = ctx.createGain(); waterLfoGain.gain.value = 0.06;
      waterLfo.connect(waterLfoGain); waterLfoGain.connect(waterGain.gain);
      waterSrc.connect(waterFilter); waterFilter.connect(waterGain); waterGain.connect(masterGain);
      waterSrc.start(); waterLfo.start();

      delayNode = ctx.createDelay(0.6); delayNode.delayTime.value = 0.28;
      const fb = ctx.createGain(); fb.gain.value = 0.32;
      const delayLp = ctx.createBiquadFilter(); delayLp.type = 'lowpass'; delayLp.frequency.value = 1400;
      delayNode.connect(delayLp); delayLp.connect(fb); fb.connect(delayNode); delayLp.connect(masterGain);

      initialized = true;
      return true;
    } catch (e) { return false; }
  }

  return {
    setEnabled(on) {
      enabled = !!on;
      if (enabled && !init()) return false;
      if (!ctx || !masterGain) return false;
      try {
        if (enabled && ctx.state === 'suspended') ctx.resume();
        const now = ctx.currentTime;
        masterGain.gain.cancelScheduledValues(now);
        masterGain.gain.setTargetAtTime(enabled ? 0.55 : 0.0, now, 0.25);
      } catch (e) {}
      return enabled;
    },
    isEnabled() { return enabled; },
    updateScrub(velocity) {
      if (!enabled || !ctx || !windFilter || !frondGain) return;
      const now = ctx.currentTime;
      const v = Math.min(1.0, Math.max(0.0, velocity));
      windFilter.frequency.setTargetAtTime(340 + v * 320, now, 0.14);
      frondGain.gain.setTargetAtTime(0.045 + v * 0.095, now, 0.12);
    },
    triggerWaterDrop(panX, intensity) {
      if (!enabled || !ctx || !masterGain) return;
      const nowMs = performance.now();
      if (nowMs - lastDropMs < 130) return;
      lastDropMs = nowMs;
      try {
        const now = ctx.currentTime;
        const osc = ctx.createOscillator();
        const env = ctx.createGain();
        const note = PENTATONIC[Math.floor(Math.random() * PENTATONIC.length)];
        osc.type = 'sine';
        osc.frequency.setValueAtTime(note * 0.92, now);
        osc.frequency.exponentialRampToValueAtTime(note, now + 0.055);
        const amp = Math.min(0.11, 0.035 + intensity * 0.065);
        env.gain.setValueAtTime(0.0001, now);
        env.gain.linearRampToValueAtTime(amp, now + 0.02);
        env.gain.exponentialRampToValueAtTime(0.0001, now + 0.65);
        osc.connect(env);
        if (typeof ctx.createStereoPanner === 'function') {
          const panner = ctx.createStereoPanner();
          panner.pan.value = Math.max(-0.85, Math.min(0.85, panX));
          env.connect(panner); panner.connect(masterGain);
          if (delayNode) panner.connect(delayNode);
        } else {
          env.connect(masterGain);
          if (delayNode) env.connect(delayNode);
        }
        osc.start(now); osc.stop(now + 0.7);
      } catch (e) {}
    },
    dispose() {
      try { if (ctx) ctx.close(); } catch (e) {}
      ctx = null; initialized = false; enabled = false;
    },
  };
}

function OasisApp() {
  const mountRef = useRef(null);
  const controlsRef = useRef(null);
  const cameraRef = useRef(null);
  const windRef = useRef(null);
  const waterMatRef = useRef(null);
  const rendererRef = useRef(null);
  const audioRef = useRef(null);
  const goldenScrubRef = useRef(0.5);
  const sunLightRef = useRef(null);
  const postMatRef = useRef(null);
  const impostorUniformsRef = useRef([]);

  const [panelOpen, setPanelOpen] = useState(false);
  const [activePreset, setActivePreset] = useState('reference');
  const [windAmp, setWindAmp] = useState(0.16);
  const [reflectStrength, setReflectStrength] = useState(0.95);
  const [exposure, setExposure] = useState(1.06);
  const [cameraGoal, setCameraGoal] = useState(null);
  const [soundOn, setSoundOn] = useState(false);
  const [orbitLocked, setOrbitLocked] = useState(true);
  const [goldenScrub, setGoldenScrub] = useState(0.5);

  useEffect(() => {
    let disposed = false;
    const container = mountRef.current;
    if (!container) return;

    const width = container.clientWidth || window.innerWidth || 1344;
    const height = container.clientHeight || window.innerHeight || 768;

    const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance', preserveDrawingBuffer: false });
    const isPhone = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '')
      || (window.matchMedia && window.matchMedia('(pointer: coarse)').matches)
      || Math.min(window.innerWidth || width, window.innerHeight || height) <= 640;
    // Shade Device Lab hard rule: phone DPR strictly 1.0 (Galaxy M02s Adreno 506); desktop capped 1.2
    const getDpr = () => (isPhone ? 1.0 : Math.min(window.devicePixelRatio || 1, 1.2));
    let curDpr = getDpr();
    renderer.setPixelRatio(curDpr);
    renderer.setSize(width, height);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.06;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.shadowMap.autoUpdate = false;
    renderer.shadowMap.needsUpdate = true;
    container.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    const scene = new THREE.Scene();
    scene.fog = new THREE.Fog('#e8c3a8', 78, 250);

    const camera = new THREE.PerspectiveCamera(45, width / height, 0.2, 360);
    camera.position.set(0, 3.85, 18.6);
    camera.lookAt(0, 0.65, -4.5);
    cameraRef.current = camera;

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.target.set(0, 0.65, -4.5);
    controls.enableDamping = true;
    controls.enabled = false;
    controls.dampingFactor = 0.06;
    controls.maxPolarAngle = Math.PI * 0.49;
    controls.minDistance = 8;
    controls.maxDistance = 42;
    controls.update();
    controlsRef.current = controls;

    scene.add(new THREE.HemisphereLight('#d8b4d8', '#c88d56', 0.98));

    const sunLight = new THREE.DirectionalLight('#ffc97a', 4.25);
    sunLight.position.copy(SUN_DIRECTION).multiplyScalar(68);
    sunLight.target.position.set(0.0, 0.0, 2.5);
    sunLight.castShadow = true;
    sunLight.shadow.mapSize.set(isPhone ? 1024 : 1536, isPhone ? 1024 : 1536);
    sunLight.shadow.radius = 2.0;
    sunLight.shadow.bias = -0.00035;
    sunLight.shadow.normalBias = 0.02;
    Object.assign(sunLight.shadow.camera, { left: -22, right: 22, top: 20, bottom: -18, near: 28, far: 115 });
    scene.add(sunLight);
    scene.add(sunLight.target);

    const bounceLight = new THREE.DirectionalLight('#f6c98e', 0.58);
    bounceLight.position.set(14, 6, 22);
    scene.add(bounceLight);

    const sky = createSkyDome(SUN_DIRECTION, isPhone);
    scene.add(sky);
    scene.add(createDesertTerrain(SUN_DIRECTION, isPhone));
    const palms = createPalmGrove(SUN_DIRECTION, renderer);
    impostorUniformsRef.current = [...(palms.impostorUniformsList || [])];
    scene.add(palms.group);
    windRef.current = palms.windUniforms;

    const water = createOasisWater(SUN_DIRECTION, renderer, isPhone);
    const foliage = createOasisFoliage(null, renderer, palms.windUniforms);
    scene.add(foliage.group);
    water.setSkyReflUniform(sky.material.uniforms.uFastRefl);
    renderer.shadowMap.needsUpdate = true;

    const moteCount = 240;
    const motePos = new Float32Array(moteCount * 3);
    const moteSeed = new Float32Array(moteCount);
    const moteSize = new Float32Array(moteCount);
    const moteRng = createRng(9931);
    for (let i = 0; i < moteCount; i++) {
      motePos[i * 3 + 0] = -12.0 + moteRng() * 24.0;
      motePos[i * 3 + 1] = 0.35 + moteRng() * 3.1;
      motePos[i * 3 + 2] = 4.5 + moteRng() * 12.5;
      moteSeed[i] = moteRng() * 6.2831;
      moteSize[i] = 0.65 + moteRng() * 1.35;
    }
    const moteGeo = new THREE.BufferGeometry();
    moteGeo.setAttribute('position', new THREE.BufferAttribute(motePos, 3));
    moteGeo.setAttribute('aSeed', new THREE.BufferAttribute(moteSeed, 1));
    moteGeo.setAttribute('aSize', new THREE.BufferAttribute(moteSize, 1));
    const moteMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      uniforms: { uTime: { value: 0.0 }, uPixelRatio: { value: isPhone ? 1.0 : Math.min(window.devicePixelRatio || 1, 1.2) } },
      vertexShader: /* glsl */ `
        in float aSeed; in float aSize;
        uniform float uTime; uniform float uPixelRatio;
        out float vAlpha;
        void main() {
          vec3 p = position;
          p.x += sin(uTime * 0.35 + aSeed) * 0.45;
          p.y += cos(uTime * 0.28 + aSeed * 1.7) * 0.25;
          vec4 mv = modelViewMatrix * vec4(p, 1.0);
          gl_Position = projectionMatrix * mv;
          float dist = max(-mv.z, 1.0);
          gl_PointSize = clamp((72.0 * aSize / dist) * uPixelRatio, 2.5, 14.0);
          float shimmer = 0.55 + 0.45 * sin(uTime * 1.1 + aSeed * 2.3);
          float sunShaftBoost = 0.65 + 0.65 * smoothstep(8.0, -7.0, p.x);
          vAlpha = shimmer * sunShaftBoost * smoothstep(28.0, 3.5, dist);
        }
      `,
      fragmentShader: /* glsl */ `
        precision mediump float;
        in float vAlpha; out vec4 fragColor;
        void main() {
          float d = length(gl_PointCoord - vec2(0.5));
          if (d > 0.5) discard;
          float core = smoothstep(0.26, 0.0, d);
          float halo = pow(1.0 - d * 2.0, 2.0) * 0.65;
          fragColor = vec4(1.0, 0.80, 0.52, (core * 0.15 + halo * 0.65) * vAlpha * 0.12);
        }
      `,
    });
    scene.add(new THREE.Points(moteGeo, moteMat));

    const mistMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
      uniforms: { uTime: { value: 0.0 } },
      vertexShader: /* glsl */ `out vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: /* glsl */ `
        precision mediump float;
        uniform float uTime; in vec2 vUv; out vec4 fragColor;
        float mHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        float mNoise(vec2 p) {
          vec2 i = floor(p), f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
          return mix(mix(mHash(i), mHash(i + vec2(1,0)), u.x), mix(mHash(i + vec2(0,1)), mHash(i + vec2(1,1)), u.x), u.y);
        }
        void main() {
          float edge = smoothstep(0.0, 0.35, vUv.x) * smoothstep(1.0, 0.65, vUv.x) * smoothstep(0.0, 0.42, vUv.y) * smoothstep(1.0, 0.55, vUv.y);
          float n = mNoise(vUv * vec2(3.6, 2.0) + vec2(uTime * 0.04, 0.0)) * 0.65 + mNoise(vUv * vec2(7.2, 4.0) - vec2(uTime * 0.03, 0.0)) * 0.35;
          float alpha = edge * smoothstep(0.45, 0.88, n) * 0.018;
          fragColor = vec4(1.0, 0.82, 0.64, alpha) * 0.32;
        }
      `,
    });
    const mistGeo = new THREE.PlaneGeometry(18, 3.6);
    const mistSpecs = [{ x: -3.5, y: 1.0, z: -5.5, ry: 0.12 }, { x: 2.0, y: 1.2, z: -7.8, ry: -0.08 }, { x: -1.0, y: 0.75, z: -1.5, ry: 0.04 }];
    const mistInst = new THREE.InstancedMesh(mistGeo, mistMat, mistSpecs.length);
    const mistDummy = new THREE.Object3D();
    mistSpecs.forEach((m, i) => {
      mistDummy.position.set(m.x, m.y, m.z);
      mistDummy.rotation.set(0, m.ry, 0);
      mistDummy.updateMatrix();
      mistInst.setMatrixAt(i, mistDummy.matrix);
    });
    mistInst.instanceMatrix.needsUpdate = true;
    mistInst.matrixAutoUpdate = false;
    mistInst.updateMatrix();
    scene.add(mistInst);

    const rtW = Math.max(1, Math.round(width * curDpr)), rtH = Math.max(1, Math.round(height * curDpr));
    const postRT = new THREE.WebGLRenderTarget(rtW, rtH, { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, type: THREE.HalfFloatType });
    postRT.depthTexture = new THREE.DepthTexture(rtW, rtH);
    postRT.depthTexture.type = THREE.UnsignedIntType;

    // Real-scene refraction buffer (RGB = linear opaque underwater scene, A = linear view depth)
    const refractRT = new THREE.WebGLRenderTarget(rtW, rtH, { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, type: THREE.HalfFloatType, depthBuffer: false });
    const refractCopyScene = new THREE.Scene();
    const refractCopyCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const refractCopyMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3, depthTest: false, depthWrite: false,
      uniforms: { tColor: { value: postRT.texture }, tDepth: { value: postRT.depthTexture } },
      vertexShader: /* glsl */ `out vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
      fragmentShader: /* glsl */ `
        precision highp float;
        uniform sampler2D tColor;
        uniform sampler2D tDepth;
        in vec2 vUv;
        out vec4 fragColor;
        void main() {
          vec3 c = texture(tColor, vUv).rgb;
          float z = texture(tDepth, vUv).r;
          float n = 0.2, f = 360.0;
          float linD = (2.0 * n * f) / (f + n - (z * 2.0 - 1.0) * (f - n));
          fragColor = vec4(c, linD);
        }
      `,
    });
    refractCopyScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), refractCopyMat));
    const waterOverlayScene = new THREE.Scene();
    const postScene = new THREE.Scene();
    const postCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const postMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3, depthTest: false, depthWrite: false,
      uniforms: {
        tDiffuse:      { value: postRT.texture },
        tDepth:        { value: postRT.depthTexture },
        uSunScreenPos: { value: new THREE.Vector2(0.07, 0.86) },
        uTexelSize:    { value: new THREE.Vector2(1.0 / rtW, 1.0 / rtH) },
        uGodrayWeight: { value: 0.52 },
        uBloomWeight:  { value: 0.22 },
        uLowEnd:       { value: isPhone ? 1.0 : 0.0 },
      },
      vertexShader: /* glsl */ `out vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
      fragmentShader: /* glsl */ `
        precision highp float;
        uniform sampler2D tDiffuse;
        uniform sampler2D tDepth;
        uniform vec2 uSunScreenPos;
        uniform vec2 uTexelSize;
        uniform float uGodrayWeight;
        uniform float uBloomWeight;
        uniform float uLowEnd;
        in vec2 vUv;
        out vec4 fragColor;

        float getLinearDepth(vec2 uv) {
          float z = texture(tDepth, clamp(uv, vec2(0.002), vec2(0.998))).r;
          float n = 0.2, f = 360.0;
          return (2.0 * n * f) / (f + n - (z * 2.0 - 1.0) * (f - n));
        }

        void main() {
          vec3 baseCol = texture(tDiffuse, vUv).rgb;
          float centerDepth = getLinearDepth(vUv);

          float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
          if (centerDepth < 90.0) {
            float occ = 0.0;
            float aoRad = clamp(0.015 * (14.0 / max(centerDepth, 3.0)), 0.004, 0.020);
            float ang0 = 0.392699;
            float ca = cos(ang0), sa = sin(ang0);
            mat2 rot = mat2(ca, -sa, sa, ca);
            vec2 aoDirs[4] = vec2[4](vec2(1.0, 0.0), vec2(-1.0, 0.0), vec2(0.0, 1.0), vec2(0.0, -1.0));
            for (int k = 0; k < 4; k++) {
              float sDepth = getLinearDepth(vUv + (rot * aoDirs[k]) * aoRad);
              float diff = centerDepth - sDepth;
              occ += smoothstep(0.04, 0.45, diff) * smoothstep(2.2, 0.2, abs(diff));
            }
            float ssao = 1.0 - clamp((occ * 0.25) * 0.46, 0.0, 0.36);
            baseCol *= mix(vec3(0.76, 0.66, 0.72), vec3(1.0), ssao);
          }

          if (centerDepth < 88.0) {
            float farFade = smoothstep(88.0, 58.0, centerDepth);
            vec2 toSunUv = uSunScreenPos - vUv;
            vec2 sunRayDir = toSunUv / max(length(toSunUv), 0.001);
            float microMaxR = clamp(0.018 * (12.0 / max(centerDepth, 3.0)), 0.005, 0.024);
            float macroMaxR = clamp(0.068 * (16.0 / max(centerDepth, 4.0)), 0.018, 0.072);
            float minBias   = 0.024 + centerDepth * 0.0046;
            float maxThick  = 0.36  + centerDepth * 0.045;

            float microShadow = 0.0;
            int ssSteps = uLowEnd > 0.5 ? 2 : 4;
            for (int s = 0; s < 4; s++) {
              if (s >= ssSteps) break;
              float t = (float(s) + 0.65) / float(ssSteps);
              vec2 rayUv = vUv + sunRayDir * (t * microMaxR);
              if (rayUv.x < 0.002 || rayUv.x > 0.998 || rayUv.y < 0.002 || rayUv.y > 0.998) break;
              float rayDepth = getLinearDepth(rayUv);
              float dz = (centerDepth - t * (0.04 + centerDepth * 0.008)) - rayDepth;
              float hit = smoothstep(minBias, minBias * 2.8, dz) * smoothstep(maxThick * 0.55, minBias * 4.5, dz);
              microShadow = max(microShadow, hit * (1.0 - t * 0.32));
            }
            float macroShadow = 0.0;
            for (int s = 0; s < 4; s++) {
              if (s >= ssSteps) break;
              float t = (float(s) + 0.70) / float(ssSteps);
              vec2 rayUv = vUv + sunRayDir * (microMaxR + t * (macroMaxR - microMaxR));
              if (rayUv.x < 0.002 || rayUv.x > 0.998 || rayUv.y < 0.002 || rayUv.y > 0.998) break;
              float rayDepth = getLinearDepth(rayUv);
              float dz = (centerDepth - (0.08 + t * (0.24 + centerDepth * 0.025))) - rayDepth;
              float hit = smoothstep(minBias * 1.4, minBias * 3.6, dz) * smoothstep(maxThick * 1.35, minBias * 6.0, dz);
              macroShadow = max(macroShadow, hit * (1.0 - t * 0.52));
            }
            float totalSSShadow = clamp(max(microShadow * 0.92, macroShadow * 0.68), 0.0, 1.0) * farFade;
            baseCol *= mix(vec3(1.0), vec3(0.68, 0.56, 0.60), totalSSShadow * 0.40);
          }

          vec2 sunPos = uSunScreenPos;
          int grSteps = uLowEnd > 0.5 ? 6 : 10;
          vec2 deltaUv = (vUv - sunPos) * (0.92 / float(grSteps));
          vec2 sampleUv = vUv - deltaUv * 0.45;
          float illumDecay = 1.0;
          vec3 godrays = vec3(0.0);
          for (int i = 0; i < 10; i++) {
            if (i >= grSteps) break;
            sampleUv -= deltaUv;
            vec2 clampedUv = clamp(sampleUv, vec2(0.002), vec2(0.998));
            vec3 s = texture(tDiffuse, clampedUv).rgb;
            float sDepth = getLinearDepth(clampedUv);
            float luma = dot(s, vec3(0.299, 0.587, 0.114));
            float isSky = smoothstep(135.0, 210.0, sDepth);
            float skyPass = isSky * smoothstep(0.28, 0.65, luma) * smoothstep(0.32, 0.62, clampedUv.y);
            godrays += s * skyPass * illumDecay;
            illumDecay *= 0.84;
          }
          godrays *= (1.0 / float(grSteps));
          vec2 toSun = vUv - sunPos;
          float sunDist = length(toSun);
          float radialFalloff = smoothstep(1.25, 0.0, sunDist);
          float ang = atan(toSun.y, toSun.x);
          float beamDetail = 0.75 + 0.25 * sin(ang * 14.0 + 1.2) * cos(ang * 7.0 - 0.5);
          vec3 col = baseCol + godrays * vec3(1.00, 0.78, 0.46) * uGodrayWeight * radialFalloff * beamDetail;
          col += vec3(1.00, 0.80, 0.50) * exp(-sunDist * 4.6) * 0.08;

          vec2 off = uTexelSize * 4.2;
          vec3 bloom = vec3(0.0);
          vec2 taps[4] = vec2[4](vec2(0.85, 0.85), vec2(-0.85, 0.85), vec2(0.85, -0.85), vec2(-0.85, -0.85));
          for (int j = 0; j < 4; j++) {
            vec3 bs = texture(tDiffuse, clamp(vUv + taps[j] * off, vec2(0.002), vec2(0.998))).rgb;
            float bl = dot(bs, vec3(0.299, 0.587, 0.114));
            bloom += bs * smoothstep(0.66, 1.15, bl);
          }
          col += (bloom * 0.25) * vec3(1.0, 0.86, 0.68) * uBloomWeight;

          col *= 1.0 - dot(vUv - 0.5, vUv - 0.5) * 0.24;
          col *= 1.42;
          // Stephen Hill ACES RRT+ODT fitted matrix (gokayfem/glsl-studies 02_dune_sea.glsl)
          const mat3 acesM1 = mat3(0.59719, 0.07600, 0.02840, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777);
          const mat3 acesM2 = mat3(1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602);
          vec3 av = acesM1 * col;
          col = clamp(acesM2 * ((av * (av + 0.0245786) - 0.000090537) / (av * (0.983729 * av + 0.4329510) + 0.238081)), 0.0, 1.0);
          col = pow(clamp(col, 0.0, 1.0), vec3(1.0 / 2.2));
          float luma = dot(col, vec3(0.299, 0.587, 0.114));
          vec3 shadowHarm    = vec3(0.24, 0.19, 0.20);
          vec3 highlightHarm = vec3(1.03, 0.97, 0.90);
          col = mix(max(col, shadowHarm * 0.32), col, smoothstep(0.0, 0.28, luma));
          col *= mix(vec3(0.96, 0.94, 1.02), highlightHarm, smoothstep(0.26, 0.84, luma));
          float newLuma = dot(col, vec3(0.299, 0.587, 0.114));
          col = mix(vec3(newLuma), col, 0.91);
          col = mix(col, col * col * (3.0 - 2.0 * col), 0.25);
          fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
        }
      `,
    });
    postScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), postMat));

    postMatRef.current = postMat;
    sunLightRef.current = sunLight;
    const audioEngine = createOasisAudioEngine();
    audioRef.current = audioEngine;

    const raycaster = new THREE.Raycaster();
    const pointerNdc = new THREE.Vector2(0, 0);
    const waterPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -(WATER_LEVEL));
    const waterHit = new THREE.Vector3();
    let rippleCursor = 0, wakeCursor = 0, lastWakeMs = 0, lastHitX = 999, lastHitZ = 999, lastPtrX = 0, lastPtrY = 0;
    let scrubWindBoost = 0, targetParallaxX = 0, targetParallaxY = 0, curParallaxX = 0, curParallaxY = 0;
    let isDraggingOrbit = false, waterElapsed = 0, downX = 0, downY = 0;

    function intersectWater(clientX, clientY) {
      const rect = renderer.domElement.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      const nx = ((clientX - rect.left) / rect.width) * 2 - 1;
      const ny = -((clientY - rect.top) / rect.height) * 2 + 1;
      pointerNdc.set(nx, ny);
      raycaster.setFromCamera(pointerNdc, camera);
      if (raycaster.ray.intersectPlane(waterPlane, waterHit)) {
        const rx = waterHit.x / 7.3, rz = (waterHit.z - 0.15) / 6.3;
        if (rx * rx + rz * rz < 1.04) return { x: waterHit.x, z: waterHit.z, nx, ny };
      }
      return { x: null, z: null, nx, ny };
    }

    let lastMainCalls = 0, lastMainTris = 0;
    window.__oasis = {
      triggerRippleNdc: (nx, ny) => {
        const rect = renderer.domElement.getBoundingClientRect();
        triggerClickRipple(rect.left + (nx * 0.5 + 0.5) * rect.width, rect.top + (-ny * 0.5 + 0.5) * rect.height);
      },
      scrubWakeNdc: (nx, ny) => {
        const rect = renderer.domElement.getBoundingClientRect();
        handleWakeTrail(rect.left + (nx * 0.5 + 0.5) * rect.width, rect.top + (-ny * 0.5 + 0.5) * rect.height, true);
      },
      setCamera: (px, py, pz, tx, ty, tz) => { camera.position.set(px, py, pz); controls.target.set(tx, ty, tz); camera.lookAt(tx, ty, tz); controls.update(); },
      getStats: () => ({
        calls: lastMainCalls,
        triangles: lastMainTris,
        programs: renderer.info.programs ? renderer.info.programs.length : 0,
        dpr: renderer.getPixelRatio(),
        isPhone,
      }),
    };

    function triggerClickRipple(clientX, clientY) {
      const hit = intersectWater(clientX, clientY);
      if (!hit || hit.x === null) return;
      water.addDropWorld(hit.x, hit.z, 0.56, -0.22);
      water.spawnSpray(hit.x, hit.z, 72, 1.05);
      audioEngine.triggerWaterDrop(hit.nx, 0.9);
    }

    function handleWakeTrail(clientX, clientY, isTouch) {
      const hit = intersectWater(clientX, clientY);
      if (!hit) return;
      const dx = hit.nx - lastPtrX, dy = hit.ny - lastPtrY;
      const speed = Math.min(1.0, Math.hypot(dx, dy) * (isTouch ? 16.0 : 12.0));
      lastPtrX = hit.nx; lastPtrY = hit.ny;
      scrubWindBoost = Math.min(0.28, scrubWindBoost + speed * 0.14);
      if (!isDraggingOrbit) { targetParallaxX = hit.nx * 0.18; targetParallaxY = hit.ny * 0.08; }
      audioEngine.updateScrub(speed);

      if (hit.x !== null) {
        const nowMs = performance.now();
        if (lastHitX > 500) { lastHitX = hit.x; lastHitZ = hit.z; return; }
        const vx = hit.x - lastHitX, vz = hit.z - lastHitZ;
        const moveDist = Math.hypot(vx, vz);
        if (nowMs - lastWakeMs > 12 && moveDist > 0.025) {
          const prevX = lastHitX, prevZ = lastHitZ;
          lastWakeMs = nowMs; lastHitX = hit.x; lastHitZ = hit.z;
          const wakeStrength = (isTouch ? -0.128 : -0.110) * (0.76 + 0.45 * speed);
          water.addWakeWorld(prevX, prevZ, hit.x, hit.z, wakeStrength, 0.25);
          if (speed > 0.32) water.spawnSpray(hit.x, hit.z, 6, 0.38 + speed * 0.35, vx / moveDist, vz / moveDist);
        }
      } else {
        lastHitX = 999; lastHitZ = 999;
      }
    }

    const domEl = renderer.domElement;
    const onPointerDown = (e) => {
      isDraggingOrbit = true; downX = e.clientX; downY = e.clientY;
      const hit = intersectWater(e.clientX, e.clientY);
      if (hit && hit.x !== null) { lastHitX = hit.x; lastHitZ = hit.z; lastPtrX = hit.nx; lastPtrY = hit.ny; }
    };
    const onPointerUp = (e) => {
      isDraggingOrbit = false;
      if (Math.hypot(e.clientX - downX, e.clientY - downY) < 10) triggerClickRipple(e.clientX, e.clientY);
      lastHitX = 999; lastHitZ = 999;
    };
    const onPointerCancel = () => { isDraggingOrbit = false; lastHitX = 999; lastHitZ = 999; };
    const onPointerMove = (e) => { handleWakeTrail(e.clientX, e.clientY, e.pointerType === 'touch'); };
    domEl.addEventListener('pointerdown', onPointerDown, { passive: true });
    window.addEventListener('pointerup', onPointerUp, { passive: true });
    window.addEventListener('pointercancel', onPointerCancel, { passive: true });
    domEl.addEventListener('pointermove', onPointerMove, { passive: true });

    function renderWithPostFX() {
      const scrubDelta = goldenScrubRef.current - 0.5;
      const sunX = clamp(0.07 + scrubDelta * 0.24, 0.02, 0.34);
      const sunY = clamp(0.86 - Math.abs(scrubDelta) * 0.14 + scrubDelta * 0.06, 0.68, 0.94);
      postMat.uniforms.uSunScreenPos.value.set(sunX, sunY);
      postMat.uniforms.uGodrayWeight.value = 0.52 + (0.5 - Math.abs(scrubDelta)) * 0.10;

      // 1. Render opaque world (including physically colored underwater seabed) into postRT
      renderer.setRenderTarget(postRT);
      renderer.render(scene, camera);
      const opCalls = renderer.info.render.calls;
      const opTris  = renderer.info.render.triangles;

      // 2. Snapshot opaque color + linear depth into refractRT for true transparent Snell refraction
      renderer.setRenderTarget(refractRT);
      renderer.render(refractCopyScene, refractCopyCam);

      // 3. Render transparent refractive water into postRT with exact hardware Z-buffer depth test (ZERO gaps!)
      water.material.uniforms.uSceneColor.value = refractRT.texture;
      renderer.setRenderTarget(postRT);
      renderer.autoClear = false;
      renderer.render(waterOverlayScene, camera);
      renderer.autoClear = true;

      lastMainCalls = opCalls + renderer.info.render.calls;
      lastMainTris  = opTris  + renderer.info.render.triangles;

      // 4. Composite post-FX to screen
      renderer.setRenderTarget(null);
      renderer.render(postScene, postCam);
    }

    waterOverlayScene.add(water.mesh);
    water.material.uniforms.uSceneColor.value = refractRT.texture;
    waterMatRef.current = water.material;

    let rafId = 0, lastTime = performance.now(), smoothDt = 0.016, dprCooldown = 0, dprScale = 1.0;
    const animate = (now) => {
      rafId = requestAnimationFrame(animate);
      const dt = Math.min((now - lastTime) * 0.001, 0.05);
      lastTime = now;
      waterElapsed += dt;
      scrubWindBoost = Math.max(0, scrubWindBoost - dt * 0.18);
      if (windRef.current) windRef.current.uWindAmp.value = Math.min(0.48, windAmp + scrubWindBoost);
      curParallaxX += (targetParallaxX - curParallaxX) * Math.min(1, dt * 4.0);
      curParallaxY += (targetParallaxY - curParallaxY) * Math.min(1, dt * 4.0);
      sky.update(dt);
      palms.update(now * 0.001);
      controls.update();
      if (!isDraggingOrbit && (Math.abs(curParallaxX) > 0.0005 || Math.abs(curParallaxY) > 0.0005)) {
        camera.position.x += curParallaxX * 0.02;
        camera.position.y += curParallaxY * 0.015;
      }
      water.mesh.update(renderer, scene, camera, dt);
      moteMat.uniforms.uTime.value = now * 0.001;
      mistMat.uniforms.uTime.value = now * 0.001;
      renderWithPostFX();
      // Adaptive DPR governor: keeps low-end mobile GPUs smooth without losing sharpness on fast GPUs
      smoothDt = smoothDt * 0.92 + dt * 0.08;
      dprCooldown = Math.max(0, dprCooldown - dt);
      if (dprCooldown <= 0 && waterElapsed > 2.5) {
        const baseDpr = getDpr();
        let nextScale = dprScale;
        if (smoothDt > 0.032 && dprScale > 0.78) nextScale = Math.max(0.78, dprScale - 0.12);
        else if (smoothDt < 0.019 && dprScale < 1.0) nextScale = Math.min(1.0, dprScale + 0.08);
        if (Math.abs(nextScale - dprScale) > 0.01) {
          dprScale = nextScale;
          curDpr = baseDpr * dprScale;
          const cw = container.clientWidth || window.innerWidth, ch = container.clientHeight || window.innerHeight;
          renderer.setPixelRatio(curDpr);
          renderer.setSize(cw, ch, false);
          const nW = Math.max(1, Math.round(cw * curDpr)), nH = Math.max(1, Math.round(ch * curDpr));
          postRT.setSize(nW, nH);
          refractRT.setSize(nW, nH);
          postMat.uniforms.uTexelSize.value.set(1.0 / nW, 1.0 / nH);
          dprCooldown = 1.8;
        }
      }
    };
    rafId = requestAnimationFrame(animate);

    const onResize = () => {
      const w = container.clientWidth || window.innerWidth;
      const h = container.clientHeight || window.innerHeight;
      camera.aspect = w / h; camera.updateProjectionMatrix();
      curDpr = getDpr();
      renderer.setPixelRatio(curDpr);
      renderer.setSize(w, h);
      const nW = Math.max(1, Math.round(w * curDpr)), nH = Math.max(1, Math.round(h * curDpr));
      postRT.setSize(nW, nH);
      refractRT.setSize(nW, nH);
      postMat.uniforms.uTexelSize.value.set(1.0 / nW, 1.0 / nH);
    };
    window.addEventListener('resize', onResize);

    return () => {
      disposed = true;
      cancelAnimationFrame(rafId);
      window.removeEventListener('resize', onResize);
      domEl.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointerup', onPointerUp);
      domEl.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointercancel', onPointerCancel);
      audioEngine.dispose();
      controls.dispose();
      refractRT.dispose();
      water.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === container) container.removeChild(renderer.domElement);
    };
  }, []);

  useEffect(() => {
    if (!cameraGoal || !cameraRef.current || !controlsRef.current) return;
    const cam = cameraRef.current, ctrl = controlsRef.current;
    const startPos = cam.position.clone(), endPos = new THREE.Vector3(...cameraGoal.pos);
    const startTgt = ctrl.target.clone(), endTgt = new THREE.Vector3(...cameraGoal.target);
    let t = 0, id = 0;
    const step = () => {
      t = Math.min(1, t + 0.05);
      const ease = 1 - Math.pow(1 - t, 3);
      cam.position.lerpVectors(startPos, endPos, ease);
      ctrl.target.lerpVectors(startTgt, endTgt, ease);
      ctrl.update();
      if (t < 1) id = requestAnimationFrame(step);
    };
    id = requestAnimationFrame(step);
    return () => cancelAnimationFrame(id);
  }, [cameraGoal]);

  useEffect(() => { if (controlsRef.current) controlsRef.current.enabled = !orbitLocked; }, [orbitLocked]);
  useEffect(() => { if (windRef.current) windRef.current.uWindAmp.value = windAmp; }, [windAmp]);
  useEffect(() => { if (waterMatRef.current) waterMatRef.current.uniforms.uReflectStrength.value = reflectStrength; }, [reflectStrength]);
  useEffect(() => { if (rendererRef.current) rendererRef.current.toneMappingExposure = exposure; }, [exposure]);
  useEffect(() => {
    goldenScrubRef.current = goldenScrub;
    if (sunLightRef.current) {
      const d = goldenScrub - 0.5;
      sunLightRef.current.color.setRGB(1.0, Math.max(0.68, Math.min(0.92, 0.84 - d * 0.16)), Math.max(0.46, Math.min(0.82, 0.64 + d * 0.22)));
      sunLightRef.current.position.set(-28 + d * 18, 18 - Math.abs(d) * 4, -22);
      if (rendererRef.current) rendererRef.current.shadowMap.needsUpdate = true;
    }
  }, [goldenScrub]);

  const toggleSound = () => {
    const next = !soundOn;
    if (audioRef.current) audioRef.current.setEnabled(next);
    setSoundOn(next);
  };

  const lockSvg = React.createElement(
    'svg',
    { width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round', strokeLinejoin: 'round' },
    React.createElement('rect', { x: 4, y: 11, width: 16, height: 10, rx: 2 }),
    orbitLocked
      ? React.createElement('path', { d: 'M8 11V7a4 4 0 0 1 8 0v4' })
      : React.createElement('path', { d: 'M8 11V7a4 4 0 0 1 7.6-1.7' })
  );

  return React.createElement(
    'div', { style: { width: '100%', height: '100%', position: 'relative' } },
    React.createElement('div', { ref: mountRef, style: { width: '100%', height: '100%' } }),
    React.createElement(
      motion.button,
      {
        className: 'hud-pill', type: 'button',
        whileHover: { scale: 1.04 }, whileTap: { scale: 0.95 },
        transition: { type: 'spring', stiffness: 420, damping: 28 },
        onClick: () => setPanelOpen((v) => !v),
      },
      React.createElement('span', { style: { width: 7, height: 7, borderRadius: '50%', background: '#f1c682', display: 'inline-block' } }),
      panelOpen ? 'Close Studio' : 'Oasis Studio'
    ),
    React.createElement(
      motion.div,
      {
        className: 'scrub-dock',
        initial: { opacity: 0, y: 16 },
        animate: { opacity: 1, y: 0 },
        transition: { type: 'spring', stiffness: 320, damping: 28 },
      },
      React.createElement(
        motion.button,
        {
          className: `sound-btn ${orbitLocked ? '' : 'on'}`,
          onClick: () => setOrbitLocked((v) => !v),
          type: 'button',
          title: orbitLocked ? 'Orbit Locked — click to unlock camera' : 'Orbit Unlocked — click to lock camera',
          'aria-label': orbitLocked ? 'Unlock Orbit Camera' : 'Lock Orbit Camera',
          whileHover: { scale: 1.05 }, whileTap: { scale: 0.93 },
          transition: { type: 'spring', stiffness: 460, damping: 26 },
        },
        lockSvg,
        orbitLocked ? 'Locked' : 'Orbit'
      ),
      React.createElement(
        motion.button,
        {
          className: `sound-btn ${soundOn ? 'on' : ''}`,
          onClick: toggleSound, type: 'button', 'aria-label': 'Toggle Oasis Sound',
          whileHover: { scale: 1.05 }, whileTap: { scale: 0.93 },
          transition: { type: 'spring', stiffness: 460, damping: 26 },
        },
        React.createElement(motion.span, {
          animate: { scale: soundOn ? [1, 1.35, 1] : 1 },
          transition: { duration: 1.6, repeat: soundOn ? Infinity : 0 },
          style: { width: 6, height: 6, borderRadius: '50%', background: soundOn ? '#9cf2d2' : '#f1c682', display: 'inline-block' },
        }),
        soundOn ? 'Sound On' : 'Sound'
      ),
      React.createElement(
        'label', { className: 'scrub-wrap' },
        React.createElement('span', null, 'Sun Scrub'),
        React.createElement('input', {
          className: 'scrub-slider', type: 'range', min: 0, max: 1, step: 0.01, value: goldenScrub,
          onChange: (e) => setGoldenScrub(parseFloat(e.target.value)),
          onInput: (e) => setGoldenScrub(parseFloat(e.target.value)),
        })
      ),
      React.createElement('span', { className: 'scrub-hint' }, orbitLocked ? 'Tap Ripple · Drag Wake' : 'Orbit Free · Tap Water')
    ),
    React.createElement(
      AnimatePresence, null,
      panelOpen && React.createElement(
        motion.div,
        {
          key: 'studio-panel',
          className: 'hud-panel',
          initial: { opacity: 0, y: -12, scale: 0.96 },
          animate: { opacity: 1, y: 0, scale: 1 },
          exit: { opacity: 0, y: -10, scale: 0.96 },
          transition: { type: 'spring', stiffness: 360, damping: 28 },
        },
        React.createElement('div', { className: 'hud-title' }, 'Camera Presets'),
        React.createElement(
          'div', { className: 'preset-grid' },
          Object.entries(CAMERA_PRESETS).map(([key, preset]) =>
            React.createElement(
              motion.button,
              {
                key, type: 'button',
                className: `preset-btn ${activePreset === key ? 'active' : ''}`,
                whileHover: { scale: 1.03 }, whileTap: { scale: 0.95 },
                transition: { type: 'spring', stiffness: 440, damping: 26 },
                onClick: () => { setActivePreset(key); setCameraGoal(preset); },
              },
              preset.label
            )
          )
        ),
        React.createElement(
          'div', { className: 'slider-row' },
          React.createElement('div', { className: 'slider-label' }, React.createElement('span', null, 'Canopy Wind Sway'), React.createElement('span', null, windAmp.toFixed(2))),
          React.createElement('input', { type: 'range', min: 0, max: 0.45, step: 0.01, value: windAmp, onChange: (e) => setWindAmp(parseFloat(e.target.value)) })
        ),
        React.createElement(
          'div', { className: 'slider-row' },
          React.createElement('div', { className: 'slider-label' }, React.createElement('span', null, 'Water Reflection'), React.createElement('span', null, Math.round(reflectStrength * 100) + '%')),
          React.createElement('input', { type: 'range', min: 0.2, max: 1.3, step: 0.05, value: reflectStrength, onChange: (e) => setReflectStrength(parseFloat(e.target.value)) })
        ),
        React.createElement(
          'div', { className: 'slider-row' },
          React.createElement('div', { className: 'slider-label' }, React.createElement('span', null, 'Filmic Exposure'), React.createElement('span', null, exposure.toFixed(2))),
          React.createElement('input', { type: 'range', min: 0.8, max: 1.4, step: 0.02, value: exposure, onChange: (e) => setExposure(parseFloat(e.target.value)) })
        ),
        React.createElement('div', { className: 'badge-row' }, React.createElement('span', null, 'Three.js 0.187.0 WebGL2'), React.createElement('span', null, 'Real-Data Oasis'))
      )
    )
  );
}

createRoot(document.getElementById('root')).render(React.createElement(OasisApp));

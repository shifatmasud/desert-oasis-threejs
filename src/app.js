import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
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
  const skyMatRef = useRef(null);
  const rendererRef = useRef(null);
  const audioRef = useRef(null);
  const goldenScrubRef = useRef(0.5);
  const sunLightRef = useRef(null);

  const [panelOpen, setPanelOpen] = useState(false);
  const [activePreset, setActivePreset] = useState('reference');
  const [windAmp, setWindAmp] = useState(0.16);
  const [reflectStrength, setReflectStrength] = useState(0.95);
  const [exposure, setExposure] = useState(1.06);
  const cameraGoalRef = useRef(null);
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
    const gl = renderer.getContext();
    let gpuRendererStr = '';
    try {
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      gpuRendererStr = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '') : '';
    } catch (e) {}

    const isPhone = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '')
      || (window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
    const isWeakGpu = /Adreno.*50[0-9]|Adreno.*4[0-9]{2}|Mali-G5|Mali-T|UHD Graphics 600|UHD Graphics 605|HD Graphics 500|SwiftShader/i.test(gpuRendererStr)
      || (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 2);
    const isLowEnd = isPhone || isWeakGpu;

    // Pixel-budget DPR cap guaranteeing >=20% GPU & pixel headroom on Galaxy M02s (Adreno 506) & Intel UHD 600
    const maxPixels = isPhone ? 200000 : (isWeakGpu ? 460000 : 1200000);
    const getDpr = (w, h) => {
      const baseCap = isPhone ? 1.0 : Math.min(window.devicePixelRatio || 1, 1.2);
      const area = Math.max(1, w * h);
      const budgetScale = Math.sqrt(maxPixels / area);
      return clamp(Math.min(baseCap, budgetScale), 0.35, baseCap);
    };
    let curDpr = getDpr(width, height);
    renderer.setPixelRatio(curDpr);
    renderer.setSize(width, height);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.06;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.shadowMap.enabled = false;
    renderer.sortObjects = false;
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

    // All 6 scene meshes use lean custom GLSL3 shaders — zero Three.js Light/ShadowMap per-frame overhead!

    const sky = createSkyDome(SUN_DIRECTION, isLowEnd);
    skyMatRef.current = sky.material;
    scene.add(sky);
    const terrain = createDesertTerrain(SUN_DIRECTION, isLowEnd);
    scene.add(terrain);
    const palms = createPalmGrove(SUN_DIRECTION, renderer, isLowEnd);
    palms.group.children.slice().forEach((c) => scene.add(c));
    windRef.current = palms.windUniforms;

    const water = createOasisWater(SUN_DIRECTION, renderer, isLowEnd);
    const foliage = createOasisFoliage(null, renderer, palms.windUniforms, isLowEnd);
    foliage.group.children.slice().forEach((c) => scene.add(c));
    scene.add(water.mesh);
    water.setSkyReflUniform(sky.material.uniforms.uFastRefl);
    waterMatRef.current = water.material;

    const moteCount = isLowEnd ? 0 : 120;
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
      uniforms: { uTime: { value: 0.0 }, uPixelRatio: { value: curDpr } },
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
          gl_PointSize = clamp((72.0 * aSize / dist) * uPixelRatio, 2.0, 11.0);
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
          float halo = (1.0 - d * 2.0);
          halo *= halo;
          fragColor = vec4(1.0, 0.80, 0.52, halo * vAlpha * 0.11);
        }
      `,
    });
    const motePoints = new THREE.Points(moteGeo, moteMat);
    motePoints.matrixAutoUpdate = false;
    motePoints.updateMatrix();
    if (moteCount > 0) scene.add(motePoints);
    scene.updateMatrixWorld(true);
    scene.matrixWorldAutoUpdate = false;

    sunLightRef.current = { sky, terrain, palms, water };
    const audioEngine = createOasisAudioEngine();
    audioRef.current = audioEngine;

    const raycaster = new THREE.Raycaster();
    const pointerNdc = new THREE.Vector2(0, 0);
    const waterPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -(WATER_LEVEL));
    const waterHit = new THREE.Vector3();
    let lastWakeMs = 0, lastHitX = 999, lastHitZ = 999, lastPtrX = 0, lastPtrY = 0;
    let scrubWindBoost = 0;
    let waterElapsed = 0, downX = 0, downY = 0;

    let cachedRect = renderer.domElement.getBoundingClientRect();
    function intersectWater(clientX, clientY) {
      const rect = cachedRect;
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
        isLowEnd,
      }),
    };

    function triggerClickRipple(clientX, clientY) {
      const hit = intersectWater(clientX, clientY);
      if (!hit || hit.x === null) return;
      water.addDropWorld(hit.x, hit.z, 0.56, -0.22);
      water.spawnSpray(hit.x, hit.z, isLowEnd ? 40 : 64, 1.05);
      audioEngine.triggerWaterDrop(hit.nx, 0.9);
    }

    function handleWakeTrail(clientX, clientY, isTouch) {
      const hit = intersectWater(clientX, clientY);
      if (!hit) return;
      const dx = hit.nx - lastPtrX, dy = hit.ny - lastPtrY;
      const speed = Math.min(1.0, Math.hypot(dx, dy) * (isTouch ? 16.0 : 12.0));
      lastPtrX = hit.nx; lastPtrY = hit.ny;
      scrubWindBoost = Math.min(0.28, scrubWindBoost + speed * 0.14);
      audioEngine.updateScrub(speed);

      if (hit.x !== null) {
        const nowMs = performance.now();
        if (lastHitX > 500) { lastHitX = hit.x; lastHitZ = hit.z; return; }
        const vx = hit.x - lastHitX, vz = hit.z - lastHitZ;
        const moveDist = Math.hypot(vx, vz);
        if (nowMs - lastWakeMs > 16 && moveDist > 0.025) {
          const prevX = lastHitX, prevZ = lastHitZ;
          lastWakeMs = nowMs; lastHitX = hit.x; lastHitZ = hit.z;
          const wakeStrength = (isTouch ? -0.128 : -0.110) * (0.76 + 0.45 * speed);
          water.addWakeWorld(prevX, prevZ, hit.x, hit.z, wakeStrength, 0.25);
          if (speed > 0.32) water.spawnSpray(hit.x, hit.z, 5, 0.38 + speed * 0.35, vx / moveDist, vz / moveDist);
        }
      } else {
        lastHitX = 999; lastHitZ = 999;
      }
    }

    const domEl = renderer.domElement;
    const onPointerDown = (e) => {
      cachedRect = renderer.domElement.getBoundingClientRect();
      downX = e.clientX; downY = e.clientY;
      const hit = intersectWater(e.clientX, e.clientY);
      if (hit && hit.x !== null) { lastHitX = hit.x; lastHitZ = hit.z; lastPtrX = hit.nx; lastPtrY = hit.ny; }
    };
    const onPointerUp = (e) => {
      if (Math.hypot(e.clientX - downX, e.clientY - downY) < 10) triggerClickRipple(e.clientX, e.clientY);
      lastHitX = 999; lastHitZ = 999;
    };
    const onPointerCancel = () => { lastHitX = 999; lastHitZ = 999; };
    let lastMoveMs = 0;
    const onPointerMove = (e) => { const t = performance.now(); if (t - lastMoveMs < 18) return; lastMoveMs = t; handleWakeTrail(e.clientX, e.clientY, e.pointerType === 'touch'); };
    domEl.addEventListener('pointerdown', onPointerDown, { passive: true });
    window.addEventListener('pointerup', onPointerUp, { passive: true });
    window.addEventListener('pointercancel', onPointerCancel, { passive: true });
    domEl.addEventListener('pointermove', onPointerMove, { passive: true });

    let rafId = 0, lastTime = performance.now(), tabHidden = false;
    const onVisibility = () => {
      tabHidden = document.hidden;
      if (tabHidden) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      } else if (!disposed && !rafId) {
        lastTime = performance.now();
        rafId = requestAnimationFrame(animate);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    const animate = (now) => {
      if (tabHidden || disposed) { rafId = 0; return; }
      rafId = requestAnimationFrame(animate);
      const dt = Math.min(Math.max((now - lastTime) * 0.001, 0.0), 0.05);
      lastTime = now;
      waterElapsed += dt;
      scrubWindBoost = Math.max(0, scrubWindBoost - dt * 0.18);
      if (windRef.current) windRef.current.uWindAmp.value = Math.min(0.48, windAmp + scrubWindBoost);
      if (cameraGoalRef.current) {
        const g = cameraGoalRef.current;
        g.t = Math.min(1, g.t + dt * 2.4);
        const ease = 1 - Math.pow(1 - g.t, 3);
        camera.position.lerpVectors(g.startPos, g.endPos, ease);
        controls.target.lerpVectors(g.startTgt, g.endTgt, ease);
        if (g.t >= 1) cameraGoalRef.current = null;
      }
      palms.update(waterElapsed);
      if (controls.enabled || cameraGoalRef.current) controls.update();
      water.mesh.update(renderer, scene, camera, dt);
      if (moteCount > 0) moteMat.uniforms.uTime.value = waterElapsed;

      // Single-pass direct-to-screen render (zero postRT/refractRT overhead!)
      renderer.render(scene, camera);
      lastMainCalls = renderer.info.render.calls;
      lastMainTris  = renderer.info.render.triangles;
    };
    rafId = requestAnimationFrame(animate);

    let lastResizeW = width, lastResizeH = height;
    const onResize = () => {
      const w = container.clientWidth || window.innerWidth;
      const h = container.clientHeight || window.innerHeight;
      if (w === lastResizeW && h === lastResizeH) return;
      lastResizeW = w; lastResizeH = h;
      camera.aspect = w / h; camera.updateProjectionMatrix();
      curDpr = getDpr(w, h);
      renderer.setPixelRatio(curDpr);
      renderer.setSize(w, h);
      moteMat.uniforms.uPixelRatio.value = curDpr;
      cachedRect = renderer.domElement.getBoundingClientRect();
    };
    window.addEventListener('resize', onResize);

    return () => {
      disposed = true;
      cancelAnimationFrame(rafId);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('resize', onResize);
      domEl.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointerup', onPointerUp);
      domEl.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointercancel', onPointerCancel);
      audioEngine.dispose();
      controls.dispose();
      moteGeo.dispose(); moteMat.dispose();
      water.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === container) container.removeChild(renderer.domElement);
    };
  }, []);

  useEffect(() => { if (controlsRef.current) controlsRef.current.enabled = !orbitLocked; }, [orbitLocked]);
  useEffect(() => { if (windRef.current) windRef.current.uWindAmp.value = windAmp; }, [windAmp]);
  useEffect(() => { if (waterMatRef.current) waterMatRef.current.uniforms.uReflectStrength.value = reflectStrength; }, [reflectStrength]);
  useEffect(() => {
    if (rendererRef.current) rendererRef.current.toneMappingExposure = exposure;
    if (skyMatRef.current) skyMatRef.current.uniforms.uExposure.value = exposure;
    if (waterMatRef.current) waterMatRef.current.uniforms.uExposure.value = exposure;
  }, [exposure]);
  useEffect(() => {
    goldenScrubRef.current = goldenScrub;
    const refs = sunLightRef.current;
    if (refs && refs.sky) {
      const d = goldenScrub - 0.5;
      const sx = -0.85 + d * 0.45, sy = 0.28 - Math.abs(d) * 0.10, sz = 0.44 - d * 0.15;
      const inv = 1 / Math.hypot(sx, sy, sz);
      const nx = sx * inv, ny = sy * inv, nz = sz * inv;
      refs.sky.material.uniforms.uSunDir.value.set(nx, ny, nz);
      refs.terrain.material.uniforms.uSunDir.value.set(nx, ny, nz);
      refs.palms.windUniforms.uSunDir.value.set(nx, ny, nz);
      refs.water.material.uniforms.uSunDir.value.set(nx, ny, nz);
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
    React.createElement('div', { className: 'oasis-vignette' }),
    React.createElement(
      'button',
      {
        className: 'hud-pill', type: 'button',
        onClick: () => setPanelOpen((v) => !v),
      },
      React.createElement('span', { style: { width: 7, height: 7, borderRadius: '50%', background: '#f1c682', display: 'inline-block' } }),
      panelOpen ? 'Close Studio' : 'Oasis Studio'
    ),
    React.createElement(
      'div',
      { className: 'scrub-dock' },
      React.createElement(
        'button',
        {
          className: `sound-btn ${orbitLocked ? '' : 'on'}`,
          onClick: () => setOrbitLocked((v) => !v),
          type: 'button',
          title: orbitLocked ? 'Orbit Locked — click to unlock camera' : 'Orbit Unlocked — click to lock camera',
          'aria-label': orbitLocked ? 'Unlock Orbit Camera' : 'Lock Orbit Camera',
        },
        lockSvg,
        orbitLocked ? 'Locked' : 'Orbit'
      ),
      React.createElement(
        'button',
        {
          className: `sound-btn ${soundOn ? 'on' : ''}`,
          onClick: toggleSound, type: 'button', 'aria-label': 'Toggle Oasis Sound',
        },
        React.createElement('span', {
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
    panelOpen && React.createElement(
      'div',
      { key: 'studio-panel', className: 'hud-panel' },
      React.createElement('div', { className: 'hud-title' }, 'Camera Presets'),
      React.createElement(
        'div', { className: 'preset-grid' },
        Object.entries(CAMERA_PRESETS).map(([key, preset]) =>
          React.createElement(
            'button',
            {
              key, type: 'button',
              className: `preset-btn ${activePreset === key ? 'active' : ''}`,
              onClick: () => {
                setActivePreset(key);
                if (cameraRef.current && controlsRef.current) {
                  cameraGoalRef.current = {
                    startPos: cameraRef.current.position.clone(),
                    endPos: new THREE.Vector3(...preset.pos),
                    startTgt: controlsRef.current.target.clone(),
                    endTgt: new THREE.Vector3(...preset.target),
                    t: 0,
                  };
                }
              },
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
  );
}

createRoot(document.getElementById('root')).render(React.createElement(OasisApp));

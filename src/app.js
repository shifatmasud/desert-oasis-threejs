import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { WATER_LEVEL, SUN_DIRECTION, clamp, createRng } from './assets.js';
import { createSkyDome, createDesertTerrain, createOasisWater, createBakedGIMap, createVolumetricLight } from './world.js';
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
  const windAmpRef = useRef(0.16);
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
    const maxPixels = isPhone ? 160000 : (isWeakGpu ? 390000 : 1200000);
    const getDpr = (w = width, h = height) => {
      const baseCap = isPhone ? 1.0 : Math.min(window.devicePixelRatio || 1, 1.2);
      return clamp(Math.min(baseCap, Math.sqrt(maxPixels / Math.max(1, w * h))), 0.30, baseCap);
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
    scene.fog = new THREE.Fog('#ccdde3', 78, 250);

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

    // All scene materials compute Hemisphere + Sun + real ShadowMap directly in custom GLSL3 shaders

    // Dedicated 1-time static DepthTexture shadow map camera (zero per-frame Three.js light/shadow overhead!)
    const shadowSize = isPhone ? 768 : 1024;
    const shadowRT = new THREE.WebGLRenderTarget(shadowSize, shadowSize, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    shadowRT.depthTexture = new THREE.DepthTexture(shadowSize, shadowSize);
    shadowRT.depthTexture.type = THREE.UnsignedIntType;
    const shadowCam = new THREE.OrthographicCamera(-22, 22, 20, -18, 28, 115);
    shadowCam.position.copy(SUN_DIRECTION).multiplyScalar(68);
    shadowCam.lookAt(0.0, 0.0, 2.5);
    shadowCam.updateMatrixWorld(true);
    const shadowBiasMat = new THREE.Matrix4().set(
      0.5, 0.0, 0.0, 0.5,
      0.0, 0.5, 0.0, 0.5,
      0.0, 0.0, 0.5, 0.5,
      0.0, 0.0, 0.0, 1.0
    );
    const depthOverrideMat = new THREE.MeshDepthMaterial({ side: THREE.DoubleSide });
    const sunLight = { position: shadowCam.position, color: new THREE.Color('#ffc97a'), updateMatrixWorld: () => { shadowCam.lookAt(0, 0, 2.5); shadowCam.updateMatrixWorld(true); }, needsShadowBake: true };

    // Warm sand bounce folded into HemisphereLight ground color to halve directional light shader cost

    const bakedGITex = createBakedGIMap();
    const sky = createSkyDome(SUN_DIRECTION, isPhone);
    const terrain = createDesertTerrain(SUN_DIRECTION, isPhone, bakedGITex);
    const palms = createPalmGrove(SUN_DIRECTION, renderer, isPhone, bakedGITex);
    impostorUniformsRef.current = [...(palms.impostorUniformsList || [])];
    windRef.current = palms.windUniforms;
    const water = createOasisWater(SUN_DIRECTION, renderer, isPhone);
    const volumetric = createVolumetricLight(SUN_DIRECTION, isPhone);
    const foliage = createOasisFoliage(null, renderer, palms.windUniforms, isPhone);
    // Front-to-back opaque order for maximum Early-Z rejection (sky drawn LAST at z=1.0)
    while (palms.group.children.length) scene.add(palms.group.children[0]);
    while (foliage.group.children.length) scene.add(foliage.group.children[0]);
    scene.add(terrain);
    water.setSkyReflUniform(sky.material.uniforms.uFastRefl);
    water.setReflectExclude(volumetric.mesh);
    const setDirectGrade = (v) => { terrain.material.userData.uDirectGrade.value = v; palms.windUniforms.uDirectGrade.value = v; };
    water.setGradeSetter(setDirectGrade);
    renderer.shadowMap.needsUpdate = true;

    const rtW = Math.max(1, Math.round(width * curDpr * 0.75)), rtH = Math.max(1, Math.round(height * curDpr * 0.75));
    const postRT = new THREE.WebGLRenderTarget(rtW, rtH, { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, type: THREE.HalfFloatType });
    postRT.depthTexture = new THREE.DepthTexture(rtW, rtH);
    postRT.depthTexture.type = THREE.UnsignedIntType;

    // Real-scene refraction buffer (RGB = linear opaque underwater scene, A = linear view depth)
    const refScale = 1.0;
    const refractRT = new THREE.WebGLRenderTarget(Math.max(1, Math.round(rtW * refScale)), Math.max(1, Math.round(rtH * refScale)), { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, type: THREE.HalfFloatType, depthBuffer: false });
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
    const postMat = null;
    postMatRef.current = postMat;
    sunLightRef.current = sunLight;
    const audioEngine = createOasisAudioEngine();
    audioRef.current = audioEngine;

    const raycaster = new THREE.Raycaster();
    const pointerNdc = new THREE.Vector2(0, 0);
    const waterPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -(WATER_LEVEL));
    const waterHit = new THREE.Vector3();
    let rippleCursor = 0, wakeCursor = 0, lastWakeMs = 0, lastHitX = 999, lastHitZ = 999, lastPtrX = 0, lastPtrY = 0;
    let scrubWindBoost = 0;
    let isDraggingOrbit = false, waterElapsed = 0, downX = 0, downY = 0;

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
      cachedRect = renderer.domElement.getBoundingClientRect();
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
    let lastMoveMs = 0;
    const onPointerMove = (e) => {
      if (!isDraggingOrbit || (e.pointerType === 'mouse' && e.buttons === 0)) return;
      const t = performance.now();
      if (t - lastMoveMs < 16) return;
      lastMoveMs = t;
      handleWakeTrail(e.clientX, e.clientY, e.pointerType === 'touch');
    };
    domEl.addEventListener('pointerdown', onPointerDown, { passive: true });
    window.addEventListener('pointerup', onPointerUp, { passive: true });
    window.addEventListener('pointercancel', onPointerCancel, { passive: true });
    domEl.addEventListener('pointermove', onPointerMove, { passive: true });

    let hasRefractSnap = false, lastRefractScrub = -1, bootFrame = 0;
    const prevRefractCamMat = new THREE.Matrix4();
    function renderWithPostFX() {
      if (sunLight.needsShadowBake) {
        bakeStaticShadows();
        if (bootFrame < 3) return;
      } else {
        let needRefract = !hasRefractSnap || Math.abs(goldenScrubRef.current - lastRefractScrub) > 1e-4;
        if (!needRefract && (controls.enabled || cameraGoalRef.current)) {
          const a = camera.matrixWorld.elements, b = prevRefractCamMat.elements;
          for (let i = 0; i < 16; i++) { if (Math.abs(a[i] - b[i]) > 1e-5) { needRefract = true; break; } }
        }
        if (needRefract) {
          prevRefractCamMat.copy(camera.matrixWorld);
          lastRefractScrub = goldenScrubRef.current;
          hasRefractSnap = true;
          water.mesh.visible = false;
          volumetric.mesh.visible = false;
          sky.material.uniforms.uFastRefl.value = 1.0;
          setDirectGrade(0.0);
          renderer.setRenderTarget(postRT);
          renderer.render(scene, camera);
          renderer.setRenderTarget(refractRT);
          renderer.render(refractCopyScene, refractCopyCam);
          renderer.setRenderTarget(null);
          setDirectGrade(1.0);
          sky.material.uniforms.uFastRefl.value = 0.0;
          water.mesh.visible = true;
          volumetric.mesh.visible = true;
          if (bootFrame < 3) return;
        }
      }
      if (bootFrame === 2) return;

      // Single-pass direct-to-screen render with real shadow map + golden-hour grading!
      renderer.render(scene, camera);
      lastMainCalls = renderer.info.render.calls;
      lastMainTris  = renderer.info.render.triangles;
    }

    scene.add(water.mesh);
    scene.add(volumetric.mesh);
    scene.add(sky);
    water.material.uniforms.uSceneColor.value = refractRT.texture;
    waterMatRef.current = water.material;
    scene.updateMatrixWorld(true);
    const bakeStaticShadows = () => {
      shadowCam.lookAt(0.0, 0.0, 2.5);
      shadowCam.updateMatrixWorld(true);
      const prevTerrainVis = terrain.visible, prevWaterVis = water.mesh.visible, prevSkyVis = sky.visible, prevVolVis = volumetric.mesh.visible;
      terrain.visible = false;
      water.mesh.visible = false;
      volumetric.mesh.visible = false;
      sky.visible = false;
      scene.overrideMaterial = depthOverrideMat;
      renderer.setRenderTarget(shadowRT);
      renderer.clear();
      renderer.render(scene, shadowCam);
      scene.overrideMaterial = null;
      renderer.setRenderTarget(null);
      terrain.visible = prevTerrainVis;
      water.mesh.visible = prevWaterVis;
      volumetric.mesh.visible = prevVolVis;
      sky.visible = prevSkyVis;
      terrain.material.userData.uShadowMap.value = shadowRT.depthTexture;
      terrain.material.userData.uShadowMatrix.value.copy(shadowBiasMat).multiply(shadowCam.projectionMatrix).multiply(shadowCam.matrixWorldInverse);
      terrain.material.userData.uHasShadow.value = 1.0;
      palms.windUniforms.uShadowMap.value = shadowRT.depthTexture;
      palms.windUniforms.uShadowMatrix.value.copy(terrain.material.userData.uShadowMatrix.value);
      palms.windUniforms.uHasShadow.value = 1.0;
      volumetric.uniforms.uShadowMap.value = shadowRT.depthTexture;
      volumetric.uniforms.uShadowMatrix.value.copy(terrain.material.userData.uShadowMatrix.value);
      volumetric.uniforms.uSunDir.value.copy(shadowCam.position).normalize();
      volumetric.uniforms.uHasShadow.value = 1.0;
      sunLight.needsShadowBake = false;
    };
    scene.matrixWorldAutoUpdate = false;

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
      if (windRef.current) windRef.current.uWindAmp.value = Math.min(0.48, windAmpRef.current + scrubWindBoost);
      if (cameraGoalRef.current) {
        const g = cameraGoalRef.current;
        g.t = Math.min(1, g.t + dt * 2.4);
        const ease = 1 - Math.pow(1 - g.t, 3);
        camera.position.lerpVectors(g.startPos, g.endPos, ease);
        controls.target.lerpVectors(g.startTgt, g.endTgt, ease);
        if (g.t >= 1) cameraGoalRef.current = null;
      }
      palms.update(waterElapsed);
      volumetric.update(waterElapsed);
      if (controls.enabled || cameraGoalRef.current) {
        controls.update();
        camera.updateMatrixWorld();
      }
      water.mesh.update(renderer, scene, camera, dt, bootFrame >= 2);
      if (bootFrame < 3) bootFrame++;
            renderWithPostFX();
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
      const nW = Math.max(1, Math.round(w * curDpr)), nH = Math.max(1, Math.round(h * curDpr));
      postRT.setSize(nW, nH);
      refractRT.setSize(Math.max(1, Math.round(nW * refScale)), Math.max(1, Math.round(nH * refScale)));
      hasRefractSnap = false;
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
      shadowRT.dispose(); depthOverrideMat.dispose();
      postRT.dispose();
      refractRT.dispose();
      refractCopyMat.dispose();
      water.dispose();
      volumetric.dispose();
      bakedGITex.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === container) container.removeChild(renderer.domElement);
    };
  }, []);



  useEffect(() => { if (controlsRef.current) controlsRef.current.enabled = !orbitLocked; }, [orbitLocked]);
  useEffect(() => { windAmpRef.current = windAmp; if (windRef.current) windRef.current.uWindAmp.value = windAmp; }, [windAmp]);
  useEffect(() => { if (waterMatRef.current) waterMatRef.current.uniforms.uReflectStrength.value = reflectStrength; }, [reflectStrength]);
  useEffect(() => { if (rendererRef.current) rendererRef.current.toneMappingExposure = exposure; }, [exposure]);
  useEffect(() => {
    goldenScrubRef.current = goldenScrub;
    if (sunLightRef.current) {
      const d = goldenScrub - 0.5;
      sunLightRef.current.color.setRGB(1.0, Math.max(0.68, Math.min(0.92, 0.84 - d * 0.16)), Math.max(0.46, Math.min(0.82, 0.64 + d * 0.22)));
      sunLightRef.current.position.set(-28 + d * 18, 18 - Math.abs(d) * 4, -22);
      sunLightRef.current.updateMatrixWorld();
      sunLightRef.current.needsShadowBake = true;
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
    React.createElement('div', { style: { position: 'fixed', inset: 0, pointerEvents: 'none', zIndex: 5, background: 'radial-gradient(ellipse at 72% 18%, rgba(255,254,248,0.09) 0%, rgba(255,255,255,0.0) 52%, rgba(28,58,86,0.08) 100%)' } }),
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
      {
        className: 'scrub-dock',
        
      },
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
        {
          key: 'studio-panel',
          className: 'hud-panel',
          
        },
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

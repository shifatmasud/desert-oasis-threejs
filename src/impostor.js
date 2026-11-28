import * as THREE from 'three';

// =========================================================================
// HEMI-OCTAHEDRAL IMPOSTOR BAKER & INSTANCED RUNTIME SHADER (WebGL2 / GLSL3)
// =========================================================================
// Bakes any 3D Object3D (Poly Haven GLTF plant or 3D palm tree) into a
// 6x6 (36-view) upper-hemisphere octahedral atlas (albedo+alpha & world normal),
// then renders N instances at 2 triangles each with smooth 3-frame barycentric
// view blending, real-time golden-hour sun lighting, botanical SSS, and shadow casting.

function hemiOctaToDir(u, v) {
  const ex = u * 2.0 - 1.0;
  const ey = v * 2.0 - 1.0;
  const x = (ex + ey) * 0.5;
  const z = (ex - ey) * 0.5;
  const y = Math.max(0.02, 1.0 - Math.abs(x) - Math.abs(z));
  return new THREE.Vector3(x, y, z).normalize();
}

export function bakeHemiOctahedralImpostor(renderer, sourceObj, opts = {}) {
  const gridSize = opts.gridSize || 6;
  const atlasSize = opts.atlasSize || 512;
  const padding = opts.padding || 1.06;

  // Measure bounding sphere of source object in local space
  const wrapper = new THREE.Group();
  const clone = sourceObj.clone(true);
  wrapper.add(clone);
  wrapper.updateMatrixWorld(true);

  const box = new THREE.Box3().setFromObject(clone);
  const center = box.getCenter(new THREE.Vector3());
  const sphere = box.getBoundingSphere(new THREE.Sphere());
  const radius = Math.max(0.1, sphere.radius * padding);

  // Recenter clone so its bounding sphere sits at origin (0, 0, 0)
  clone.position.sub(center);
  wrapper.updateMatrixWorld(true);

  const bakeScene = new THREE.Scene();
  bakeScene.add(wrapper);

  // Neutral diffuse-only bake lighting so runtime shader applies dynamic sun + shadow + SSS cleanly
  const bakeAmb = new THREE.AmbientLight(0xffffff, 1.35);
  const bakeHemi = new THREE.HemisphereLight(0xffffff, 0x555555, 0.55);
  bakeScene.add(bakeAmb);
  bakeScene.add(bakeHemi);

  const albedoRT = new THREE.WebGLRenderTarget(atlasSize, atlasSize, {
    minFilter: THREE.LinearMipmapLinearFilter,
    magFilter: THREE.LinearFilter,
    format: THREE.RGBAFormat,
    type: THREE.UnsignedByteType,
    generateMipmaps: true,
    depthBuffer: true,
  });
  albedoRT.texture.colorSpace = THREE.SRGBColorSpace;

  const normalRT = new THREE.WebGLRenderTarget(atlasSize, atlasSize, {
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    format: THREE.RGBAFormat,
    type: THREE.UnsignedByteType,
    generateMipmaps: false,
    depthBuffer: true,
  });

  // World-space normal override material (encodes world normal into [0,1] RGB)
  const worldNormalMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      out vec3 vWGrad;
      void main() {
        vWGrad = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      in vec3 vWGrad;
      out vec4 fragColor;
      void main() {
        vec3 n = normalize(vWGrad) * (gl_FrontFacing ? 1.0 : -1.0);
        fragColor = vec4(n * 0.5 + 0.5, 1.0);
      }
    `,
  });

  const cam = new THREE.OrthographicCamera(-radius, radius, radius, -radius, 0.05, radius * 5.0);
  const prevTarget = renderer.getRenderTarget();
  const prevViewport = renderer.getViewport(new THREE.Vector4());
  const prevScissor = renderer.getScissor(new THREE.Vector4());
  const prevScissorTest = renderer.getScissorTest();
  const prevAutoClear = renderer.autoClear;
  const prevClearAlpha = renderer.getClearAlpha();
  const prevClearColor = renderer.getClearColor(new THREE.Color());
  const prevToneMapping = renderer.toneMapping;
  const prevShadowEnabled = renderer.shadowMap.enabled;

  renderer.autoClear = false;
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.shadowMap.enabled = false;

  const cellPx = atlasSize / gridSize;

  function renderAtlas(target, overrideMat) {
    bakeScene.overrideMaterial = overrideMat;
    renderer.setRenderTarget(target);
    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, atlasSize, atlasSize);
    renderer.setClearColor(overrideMat ? 0x80ff80 : 0x000000, 0.0);
    renderer.clear(true, true, true);
    renderer.setScissorTest(true);

    for (let iy = 0; iy < gridSize; iy++) {
      for (let ix = 0; ix < gridSize; ix++) {
        const u = gridSize > 1 ? ix / (gridSize - 1) : 0.5;
        const v = gridSize > 1 ? iy / (gridSize - 1) : 0.5;
        const dir = hemiOctaToDir(u, v);

        cam.position.copy(dir).multiplyScalar(radius * 2.2);
        cam.up.set(0, 1, 0);
        if (Math.abs(dir.y) > 0.995) cam.up.set(0, 0, -1);
        cam.lookAt(0, 0, 0);
        cam.updateMatrixWorld();

        const vx = Math.floor(ix * cellPx);
        const vy = Math.floor(iy * cellPx);
        const vw = Math.floor((ix + 1) * cellPx) - vx;
        const vh = Math.floor((iy + 1) * cellPx) - vy;

        renderer.setViewport(vx, vy, vw, vh);
        renderer.setScissor(vx, vy, vw, vh);
        renderer.clearDepth();
        renderer.render(bakeScene, cam);
      }
    }
    renderer.setScissorTest(false);
    bakeScene.overrideMaterial = null;
  }

  renderAtlas(albedoRT, null);
  renderAtlas(normalRT, worldNormalMat);

  // Restore renderer state cleanly (including full viewport & scissor!)
  renderer.setRenderTarget(prevTarget);
  renderer.setViewport(prevViewport);
  renderer.setScissor(prevScissor);
  renderer.setScissorTest(prevScissorTest);
  renderer.autoClear = prevAutoClear;
  renderer.setClearColor(prevClearColor, prevClearAlpha);
  renderer.toneMapping = prevToneMapping;
  renderer.shadowMap.enabled = prevShadowEnabled;
  worldNormalMat.dispose();

  return {
    albedoTex: albedoRT.texture,
    normalTex: normalRT.texture,
    albedoRT,
    normalRT,
    gridSize,
    radius,
    centerOffset: center,
  };
}

export function createOctahedralImpostorMesh(atlas, transforms, colors, sunDir, opts = {}) {
  const count = transforms.length;
  const baseGeo = new THREE.PlaneGeometry(2.0, 2.0, 1, 1);

  // Per-instance attributes: center+scale (vec4), yaw+tint (vec4)
  const instPosScale = new Float32Array(count * 4);
  const instYaw = new Float32Array(count);
  const instColor = new Float32Array(count * 3);

  const tmpPos = new THREE.Vector3();
  const tmpQuat = new THREE.Quaternion();
  const tmpScale = new THREE.Vector3();
  const tmpEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  const tmpOff = new THREE.Vector3();

  for (let i = 0; i < count; i++) {
    transforms[i].decompose(tmpPos, tmpQuat, tmpScale);
    tmpEuler.setFromQuaternion(tmpQuat, 'YXZ');
    const sc = (tmpScale.x + tmpScale.y + tmpScale.z) / 3.0;
    tmpOff.copy(atlas.centerOffset).multiply(tmpScale).applyQuaternion(tmpQuat);
    instPosScale[i * 4 + 0] = tmpPos.x + tmpOff.x;
    instPosScale[i * 4 + 1] = tmpPos.y + tmpOff.y;
    instPosScale[i * 4 + 2] = tmpPos.z + tmpOff.z;
    instPosScale[i * 4 + 3] = atlas.radius * sc;
    instYaw[i] = tmpEuler.y;
    const c = colors && colors[i] ? colors[i] : new THREE.Color(1, 1, 1);
    instColor[i * 3 + 0] = c.r;
    instColor[i * 3 + 1] = c.g;
    instColor[i * 3 + 2] = c.b;
  }

  const geo = new THREE.InstancedBufferGeometry();
  geo.index = baseGeo.index;
  geo.attributes.position = baseGeo.attributes.position;
  geo.attributes.uv = baseGeo.attributes.uv;
  geo.setAttribute('aInstPosScale', new THREE.InstancedBufferAttribute(instPosScale, 4));
  geo.setAttribute('aInstYaw', new THREE.InstancedBufferAttribute(instYaw, 1));
  geo.setAttribute('aInstColor', new THREE.InstancedBufferAttribute(instColor, 3));
  geo.instanceCount = count;
  geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 2, 0), 80);

  const sssColor = new THREE.Color(opts.sssColor || '#c8b848');
  const sssStrength = opts.sssStrength !== undefined ? opts.sssStrength : 0.36;
  const fogColor = new THREE.Color(opts.fogColor || '#e8c3a8');
  const alphaCutoff = opts.alphaCutoff !== undefined ? opts.alphaCutoff : 0.36;

  const uniforms = {
    tAlbedo: { value: atlas.albedoTex },
    tNormal: { value: atlas.normalTex },
    uGridSize: { value: atlas.gridSize },
    uSunDir: { value: sunDir.clone() },
    uSssColor: { value: sssColor },
    uSssStrength: { value: sssStrength },
    uFogColor: { value: fogColor },
    uFogNear: { value: 78.0 },
    uFogFar: { value: 250.0 },
    uAlphaCutoff: { value: alphaCutoff },
  };

  const vertexShader = /* glsl */ `
    in vec4 aInstPosScale;
    in float aInstYaw;
    in vec3 aInstColor;

    uniform float uGridSize;

    out vec2 vQuadUv;
    out vec3 vInstColor;
    out vec3 vWorldPos;
    out float vInstYaw;
    out float vGridFrac;
    out vec2 vCell0;
    out vec2 vCell1;
    out vec2 vCell2;
    out vec3 vWeights;

    vec2 dirToHemiOcta(vec3 d) {
      d.y = max(d.y, 0.0001);
      d /= (abs(d.x) + abs(d.y) + abs(d.z));
      vec2 oct = vec2(d.x + d.z, d.x - d.z);
      return clamp(oct * 0.5 + 0.5, 0.0, 1.0);
    }

    void main() {
      vec3 center = aInstPosScale.xyz;
      float rad = aInstPosScale.w;

      // Camera-facing spherical billboard basis aligned to world up
      vec3 toCam = normalize(cameraPosition - center);
      vec3 upHint = abs(toCam.y) > 0.99 ? vec3(0.0, 0.0, -1.0) : vec3(0.0, 1.0, 0.0);
      vec3 right = normalize(cross(upHint, toCam));
      vec3 up = cross(toCam, right);

      vec3 worldPos = center + (right * position.x + up * position.y) * rad;
      vWorldPos = worldPos;
      vQuadUv = uv;
      vInstColor = aInstColor;
      vInstYaw = aInstYaw;

      // Rotate view direction into instance local space (inverse Y rotation)
      float cy = cos(-aInstYaw), sy = sin(-aInstYaw);
      vec3 localV = vec3(toCam.x * cy + toCam.z * sy, toCam.y, -toCam.x * sy + toCam.z * cy);

      vec2 octUv = dirToHemiOcta(normalize(localV));
      float cells = uGridSize - 1.0;
      vec2 gridPos = octUv * cells;
      vec2 baseCell = min(floor(gridPos), vec2(cells - 1.0));
      vec2 f = clamp(gridPos - baseCell, 0.0, 1.0);

      // Barycentric 3-frame triangle interpolation for pop-free orbiting
      vec2 c0 = baseCell;
      vec2 c1 = baseCell + vec2(1.0, 1.0);
      vec2 c2;
      vec3 w;
      if (f.x >= f.y) {
        c2 = baseCell + vec2(1.0, 0.0);
        w = vec3(1.0 - f.x, f.y, f.x - f.y);
      } else {
        c2 = baseCell + vec2(0.0, 1.0);
        w = vec3(1.0 - f.y, f.x, f.y - f.x);
      }

      vCell0 = c0;
      vCell1 = c1;
      vCell2 = c2;
      vWeights = w;
      vGridFrac = 1.0 / uGridSize;

      gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
    }
  `;

  const fragmentShader = /* glsl */ `
    precision highp float;

    uniform sampler2D tAlbedo;
    uniform sampler2D tNormal;
    uniform vec3 uSunDir;
    uniform vec3 uSssColor;
    uniform float uSssStrength;
    uniform vec3 uFogColor;
    uniform float uFogNear;
    uniform float uFogFar;
    uniform float uAlphaCutoff;

    in vec2 vQuadUv;
    in vec3 vInstColor;
    in vec3 vWorldPos;
    in float vInstYaw;
    in float vGridFrac;
    in vec2 vCell0;
    in vec2 vCell1;
    in vec2 vCell2;
    in vec3 vWeights;

    out vec4 fragColor;

    void main() {
      // Clamp inner UV slightly to avoid atlas cell bleed
      vec2 localUv = clamp(vQuadUv, vec2(0.015), vec2(0.985));
      vec2 uv0 = (vCell0 + localUv) * vGridFrac;
      vec2 uv1 = (vCell1 + localUv) * vGridFrac;
      vec2 uv2 = (vCell2 + localUv) * vGridFrac;

      vec4 a0 = texture(tAlbedo, uv0);
      vec4 a1 = texture(tAlbedo, uv1);
      vec4 a2 = texture(tAlbedo, uv2);

      float alpha = a0.a * vWeights.x + a1.a * vWeights.y + a2.a * vWeights.z;
      if (alpha < uAlphaCutoff) discard;

      // Premultiplied-safe color blend so transparent neighbor pixels never darken edges
      float wSum = max(0.001, a0.a * vWeights.x + a1.a * vWeights.y + a2.a * vWeights.z);
      vec3 albedo = (a0.rgb * a0.a * vWeights.x + a1.rgb * a1.a * vWeights.y + a2.rgb * a2.a * vWeights.z) / wSum;
      albedo *= vInstColor;

      vec3 n0 = texture(tNormal, uv0).xyz * 2.0 - 1.0;
      vec3 n1 = texture(tNormal, uv1).xyz * 2.0 - 1.0;
      vec3 n2 = texture(tNormal, uv2).xyz * 2.0 - 1.0;
      vec3 localN = normalize(n0 * (a0.a * vWeights.x) + n1 * (a1.a * vWeights.y) + n2 * (a2.a * vWeights.z) + vec3(0.0, 0.001, 0.0));

      // Rotate local normal back to world space by instance yaw
      float cy = cos(vInstYaw), sy = sin(vInstYaw);
      vec3 N = normalize(vec3(localN.x * cy + localN.z * sy, localN.y, -localN.x * sy + localN.z * cy));
      vec3 L = normalize(uSunDir);
      vec3 V = normalize(cameraPosition - vWorldPos);

      // Height-based root contact AO
      float hAO = mix(0.32, 1.0, smoothstep(0.05, 0.58, vQuadUv.y));
      albedo *= hAO;

      // Dynamic golden-hour lighting (matte-waxy foliage, no plastic specular!)
      float ndl = max(dot(N, L), 0.0);
      float wrapL = clamp(dot(N, L) * 0.5 + 0.5, 0.0, 1.0);
      vec3 sunCol = vec3(1.0, 0.79, 0.48) * 1.45;
      vec3 hemiCol = mix(vec3(0.28, 0.18, 0.14), vec3(0.56, 0.47, 0.62), N.y * 0.5 + 0.5) * 0.68;

      float backL = pow(clamp(dot(V, -L), 0.0, 1.0), 3.2) * smoothstep(0.22, 0.92, wrapL);
      vec3 sss = uSssColor * albedo * backL * uSssStrength * hAO;

      vec3 lit = albedo * (hemiCol + sunCol * (ndl * 0.82 + wrapL * 0.18)) + sss;

      // Match scene linear fog
      float dist = length(cameraPosition - vWorldPos);
      float fogF = smoothstep(uFogNear, uFogFar, dist);
      lit = mix(lit, uFogColor, fogF);

      fragColor = vec4(lit, 1.0);
    }
  `;

  const mat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms,
    vertexShader,
    fragmentShader,
    side: THREE.DoubleSide,
  });

  // Alpha-tested shadow depth material so impostor palms cast long directional shadows!
  const depthMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms: {
      tAlbedo: { value: atlas.albedoTex },
      uGridSize: { value: atlas.gridSize },
      uAlphaCutoff: { value: alphaCutoff },
    },
    vertexShader: /* glsl */ `
      in vec4 aInstPosScale;
      in float aInstYaw;
      uniform float uGridSize;
      out vec2 vUv;
      vec2 dirToHemiOcta(vec3 d) {
        d.y = max(d.y, 0.0001);
        d /= (abs(d.x) + abs(d.y) + abs(d.z));
        vec2 oct = vec2(d.x + d.z, d.x - d.z);
        return clamp(oct * 0.5 + 0.5, 0.0, 1.0);
      }
      void main() {
        vec3 center = aInstPosScale.xyz;
        float rad = aInstPosScale.w;
        // Shadow camera looks along -viewMatrix row 2
        vec3 toLight = normalize(vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]));
        vec3 upHint = abs(toLight.y) > 0.99 ? vec3(0.0, 0.0, -1.0) : vec3(0.0, 1.0, 0.0);
        vec3 right = normalize(cross(upHint, toLight));
        vec3 up = cross(toLight, right);
        vec3 worldPos = center + (right * position.x + up * position.y) * rad;
        float cy = cos(-aInstYaw), sy = sin(-aInstYaw);
        vec3 localL = vec3(toLight.x * cy + toLight.z * sy, toLight.y, -toLight.x * sy + toLight.z * cy);
        vec2 cell = floor(dirToHemiOcta(normalize(localL)) * (uGridSize - 1.0) + 0.5);
        vUv = (cell + clamp(uv, vec2(0.02), vec2(0.98))) / uGridSize;
        gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform sampler2D tAlbedo;
      uniform float uAlphaCutoff;
      in vec2 vUv;
      out vec4 fragColor;
      void main() {
        if (texture(tAlbedo, vUv).a < uAlphaCutoff) discard;
        fragColor = vec4(1.0);
      }
    `,
    side: THREE.DoubleSide,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.castShadow = !!opts.castShadow;
  mesh.receiveShadow = false;
  if (opts.castShadow) mesh.customDepthMaterial = depthMat;
  mesh.userData.impostorUniforms = uniforms;
  return mesh;
}

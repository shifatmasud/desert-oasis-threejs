import * as THREE from 'three';

// =========================================================================
// GPGPU PING-PONG WAVE SOLVER & PROJECTED-AREA CAUSTICS GENERATOR
// Ported from shifatmasud/Water-Sim (HalfFloatType WebGL2 mobile-safe)
// =========================================================================

const commonVertexShader = /* glsl */ `
  varying vec2 v_uv;
  void main() {
    v_uv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const dropShaderFs = /* glsl */ `
  const float PI = 3.141592653589793;
  uniform sampler2D u_texture;
  uniform vec2 u_center;
  uniform float u_radius;
  uniform float u_strength;
  varying vec2 v_uv;

  void main() {
    vec4 info = texture2D(u_texture, v_uv);
    float drop = max(0.0, 1.0 - length(u_center - v_uv) / u_radius);
    drop = 0.5 - cos(drop * PI) * 0.5;
    info.r += drop * u_strength;
    gl_FragColor = info;
  }
`;

const updateShaderFs = /* glsl */ `
  uniform sampler2D u_texture;
  uniform vec2 u_delta;
  uniform float u_damping;
  varying vec2 v_uv;

  void main() {
    vec4 info = texture2D(u_texture, v_uv);
    vec2 dx = vec2(u_delta.x, 0.0);
    vec2 dy = vec2(0.0, u_delta.y);
    float average = (
      texture2D(u_texture, v_uv - dx).r +
      texture2D(u_texture, v_uv + dx).r +
      texture2D(u_texture, v_uv - dy).r +
      texture2D(u_texture, v_uv + dy).r
    ) * 0.25;
    info.g += (average - info.r) * 2.0;
    info.g *= u_damping;
    info.r += info.g;
    // Soft shoreline boundary absorption so waves never ring forever on edges
    float edge = min(min(v_uv.x, 1.0 - v_uv.x), min(v_uv.y, 1.0 - v_uv.y));
    float absorb = smoothstep(0.0, 0.06, edge);
    info.rg *= mix(0.82, 1.0, absorb);
    gl_FragColor = info;
  }
`;

const normalShaderFs = /* glsl */ `
  uniform sampler2D u_texture;
  uniform vec2 u_delta;
  varying vec2 v_uv;

  void main() {
    vec4 info = texture2D(u_texture, v_uv);
    vec3 dx = vec3(u_delta.x, texture2D(u_texture, v_uv + vec2(u_delta.x, 0.0)).r - info.r, 0.0);
    vec3 dy = vec3(0.0, texture2D(u_texture, v_uv + vec2(0.0, u_delta.y)).r - info.r, u_delta.y);
    info.ba = normalize(cross(dy, dx)).xz;
    gl_FragColor = info;
  }
`;

const causticsVertexShader = /* glsl */ `
  uniform sampler2D u_waterTexture;
  uniform vec3 u_lightDir;
  uniform float u_poolHeight;

  varying vec3 v_oldPos;
  varying vec3 v_newPos;

  vec3 projectRay(vec3 origin, vec3 ray) {
    float denom = min(-0.12, ray.y);
    float t = (-origin.y - u_poolHeight) / denom;
    return origin + ray * t;
  }

  void main() {
    vec4 info = texture2D(u_waterTexture, uv);
    // Clamp normal slope gently so steep wake trails focus cleanly without polygon fold-over
    vec2 nSlope = clamp(info.ba * 0.58, vec2(-0.62), vec2(0.62));
    float ba2 = min(0.85, dot(nSlope, nSlope));
    vec3 normal = normalize(vec3(nSlope.x, sqrt(1.0 - ba2), nSlope.y));

    vec3 L = normalize(u_lightDir);
    vec3 refractedLight = refract(-L, vec3(0.0, 1.0, 0.0), 1.0 / 1.333);
    vec3 refractedRay   = refract(-L, normal, 1.0 / 1.333);

    vec3 origin = vec3(position.x, 0.0, -position.y);
    v_oldPos = projectRay(origin, refractedLight);
    origin.y += clamp(info.r, -0.35, 0.35) * 0.35;
    v_newPos = projectRay(origin, refractedRay);

    // Keep refracted projection centered 1:1 with simulation UV (fix Y flip & light-angle shift)
    vec2 flatShift = v_oldPos.xz - origin.xz;
    vec2 centeredXZ = v_newPos.xz - flatShift;
    gl_Position = vec4(centeredXZ.x, -centeredXZ.y, 0.0, 1.0);
  }
`;

const causticsFragmentShader = /* glsl */ `
  varying vec3 v_oldPos;
  varying vec3 v_newPos;

  void main() {
    float oldArea = length(dFdx(v_oldPos)) * length(dFdy(v_oldPos));
    float newArea = max(oldArea * 0.14, length(dFdx(v_newPos)) * length(dFdy(v_newPos)));
    // Pure focused caustic energy above flat-water baseline, with smooth soft-knee compression
    float ratio = oldArea / newArea;
    float focus = max(0.0, ratio - 0.92);
    float intensity = (focus / (1.0 + focus * 0.75)) * 0.55;
    gl_FragColor = vec4(intensity, 0.0, 0.0, 1.0);
  }
`;

const blurVertexShader = /* glsl */ `
  varying vec2 v_uv;
  void main() {
    v_uv = uv;
    gl_Position = vec4(position, 1.0);
  }
`;

const blurFragmentShader = /* glsl */ `
  uniform sampler2D u_texture;
  uniform vec2 u_delta;
  varying vec2 v_uv;

  const float weights[5] = float[5](0.227027, 0.1945946, 0.1216216, 0.054054, 0.016216);

  void main() {
    vec4 original = texture2D(u_texture, v_uv);
    float blurred = original.r * weights[0];
    for (int i = 1; i < 5; i++) {
      vec2 offset = float(i) * u_delta;
      blurred += texture2D(u_texture, v_uv + offset).r * weights[i];
      blurred += texture2D(u_texture, v_uv - offset).r * weights[i];
    }
    gl_FragColor = vec4(blurred, original.gba);
  }
`;

export class GPGPUWater {
  constructor(renderer, size = 128) {
    this.size = size;
    this.renderer = renderer;
    this.scene = new THREE.Scene();
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

    const rtOpts = {
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      depthBuffer: false,
      stencilBuffer: false,
    };
    this.targets = {
      read: new THREE.WebGLRenderTarget(size, size, rtOpts),
      write: new THREE.WebGLRenderTarget(size, size, rtOpts),
      swap() { const t = this.read; this.read = this.write; this.write = t; },
    };

    this.dropMat = new THREE.ShaderMaterial({
      uniforms: {
        u_texture: { value: null },
        u_center: { value: new THREE.Vector2() },
        u_radius: { value: 0.04 },
        u_strength: { value: 0.0 },
      },
      vertexShader: commonVertexShader,
      fragmentShader: dropShaderFs,
      depthTest: false,
      depthWrite: false,
    });
    this.updateMat = new THREE.ShaderMaterial({
      uniforms: {
        u_texture: { value: null },
        u_delta: { value: new THREE.Vector2(1 / size, 1 / size) },
        u_damping: { value: 0.972 },
      },
      vertexShader: commonVertexShader,
      fragmentShader: updateShaderFs,
      depthTest: false,
      depthWrite: false,
    });
    this.normalMat = new THREE.ShaderMaterial({
      uniforms: {
        u_texture: { value: null },
        u_delta: { value: new THREE.Vector2(1 / size, 1 / size) },
      },
      vertexShader: commonVertexShader,
      fragmentShader: normalShaderFs,
      depthTest: false,
      depthWrite: false,
    });

    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.updateMat);
    this.scene.add(this.mesh);
  }

  _renderPass() {
    const prevTarget = this.renderer.getRenderTarget();
    const prevTone = this.renderer.toneMapping;
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.setRenderTarget(this.targets.write);
    this.renderer.render(this.scene, this.camera);
    this.renderer.setRenderTarget(prevTarget);
    this.renderer.toneMapping = prevTone;
    this.targets.swap();
  }

  addDrop(u, v, radius = 0.042, strength = -0.14) {
    this.mesh.material = this.dropMat;
    this.dropMat.uniforms.u_center.value.set(u, v);
    this.dropMat.uniforms.u_radius.value = radius;
    this.dropMat.uniforms.u_strength.value = strength;
    this.dropMat.uniforms.u_texture.value = this.targets.read.texture;
    this._renderPass();
  }

  step() {
    this.mesh.material = this.updateMat;
    this.updateMat.uniforms.u_texture.value = this.targets.read.texture;
    this._renderPass();
  }

  updateNormals() {
    this.mesh.material = this.normalMat;
    this.normalMat.uniforms.u_texture.value = this.targets.read.texture;
    this._renderPass();
  }

  getTexture() { return this.targets.read.texture; }

  dispose() {
    this.targets.read.dispose();
    this.targets.write.dispose();
    this.mesh.geometry.dispose();
    this.dropMat.dispose();
    this.updateMat.dispose();
    this.normalMat.dispose();
  }
}

export class CausticsGenerator {
  constructor(size = 256) {
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.scene = new THREE.Scene();

    const rtOpts = {
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      depthBuffer: false,
      stencilBuffer: false,
    };
    this.target = new THREE.WebGLRenderTarget(size, size, rtOpts);
    this.blurTarget = new THREE.WebGLRenderTarget(size, size, rtOpts);

    const gridGeo = new THREE.PlaneGeometry(2, 2, 64, 64);
    this.material = new THREE.ShaderMaterial({
      uniforms: {
        u_waterTexture: { value: null },
        u_lightDir: { value: new THREE.Vector3(-0.6, 0.72, 0.35).normalize() },
        u_poolHeight: { value: 0.95 },
      },
      vertexShader: causticsVertexShader,
      fragmentShader: causticsFragmentShader,
      depthTest: false,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      transparent: true,
    });
    this.mesh = new THREE.Mesh(gridGeo, this.material);
    this.scene.add(this.mesh);

    this.blurMaterial = new THREE.ShaderMaterial({
      uniforms: {
        u_texture: { value: null },
        u_delta: { value: new THREE.Vector2() },
      },
      vertexShader: blurVertexShader,
      fragmentShader: blurFragmentShader,
      depthTest: false,
      depthWrite: false,
    });
    this.blurScene = new THREE.Scene();
    this.blurPlane = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.blurMaterial);
    this.blurScene.add(this.blurPlane);
  }

  update(renderer, waterTexture, lightDir) {
    const prevTarget = renderer.getRenderTarget();
    const prevTone = renderer.toneMapping;
    renderer.toneMapping = THREE.NoToneMapping;

    // 1. Project refracted triangles onto lagoon floor to compute Jacobian caustics
    this.material.uniforms.u_waterTexture.value = waterTexture;
    // Keep steep enough Y angle so refracted caustics stay inside the basin at golden hour
    this.material.uniforms.u_lightDir.value.set(lightDir.x * 0.45, Math.max(0.68, lightDir.y + 0.42), lightDir.z * 0.45).normalize();
    renderer.setRenderTarget(this.target);
    renderer.setClearColor(0x000000, 1.0);
    renderer.clear();
    renderer.render(this.scene, this.camera);

    // 2. Two-pass separable 5-tap Gaussian blur
    this.blurMaterial.uniforms.u_texture.value = this.target.texture;
    this.blurMaterial.uniforms.u_delta.value.set(1.0 / this.target.width, 0.0);
    renderer.setRenderTarget(this.blurTarget);
    renderer.render(this.blurScene, this.camera);

    this.blurMaterial.uniforms.u_texture.value = this.blurTarget.texture;
    this.blurMaterial.uniforms.u_delta.value.set(0.0, 1.0 / this.target.height);
    renderer.setRenderTarget(this.target);
    renderer.render(this.blurScene, this.camera);

    renderer.setRenderTarget(prevTarget);
    renderer.toneMapping = prevTone;
  }

  getTexture() { return this.target.texture; }

  dispose() {
    this.target.dispose();
    this.blurTarget.dispose();
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.blurPlane.geometry.dispose();
    this.blurMaterial.dispose();
  }
}

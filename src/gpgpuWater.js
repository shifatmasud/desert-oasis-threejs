import * as THREE from 'three';

// =========================================================================
// GPGPU PING-PONG 2D WAVE SOLVER & EXACT WATER-SIM CAUSTICS GENERATOR
// Ported 1:1 from https://github.com/shifatmasud/Water-Sim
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

// Exact CausticsGenerator shaders from shifatmasud/Water-Sim/components/WebGL/CausticsGenerator.ts
const causticsVertexShader = /* glsl */ `
  uniform sampler2D u_waterTexture;
  uniform vec3 u_lightDir;
  uniform float u_poolHeight;

  varying vec3 v_oldPos;
  varying vec3 v_newPos;

  // Projects a ray from a point on the water surface to the pool floor
  vec3 project(vec3 origin, vec3 ray) {
    // Simplified intersection with a plane at y = -poolHeight
    float t = (-origin.y - u_poolHeight) / ray.y;
    return origin + ray * t;
  }

  void main() {
    // Sample the water simulation texture to get height and normals
    vec4 info = texture2D(u_waterTexture, uv);

    // Normals are packed into .ba channels
    vec3 normal = normalize(vec3(info.b, sqrt(max(0.0, 1.0 - dot(info.ba, info.ba))), info.a));

    // Refract the light vector through the water surface
    vec3 refractedLight = refract(-u_lightDir, vec3(0.0, 1.0, 0.0), 1.0 / 1.333);
    vec3 refractedRay = refract(-u_lightDir, normal, 1.0 / 1.333);

    // Calculate the position on the floor if the water were flat vs. wavy
    vec3 origin = vec3(position.x, 0.0, -position.y); // Plane is rotated
    v_oldPos = project(origin, refractedLight);
    origin.y += info.r; // Displace by wave height
    v_newPos = project(origin, refractedRay);

    // Set gl_Position to project the distorted vertices onto the caustics map
    gl_Position = vec4(v_newPos.xz, 0.0, 1.0);
  }
`;

const causticsFragmentShader = /* glsl */ `
  varying vec3 v_oldPos;
  varying vec3 v_newPos;

  void main() {
    // The change in area of the projected triangles gives the caustic intensity.
    // Where the area shrinks, light is focused (bright); where it expands, light is dispersed (dark).
    float oldArea = length(dFdx(v_oldPos)) * length(dFdy(v_oldPos));
    float newArea = length(dFdx(v_newPos)) * length(dFdy(v_newPos));

    // We store the caustic intensity in the red channel.
    gl_FragColor = vec4(oldArea / max(newArea, 1e-6) * 0.2, 1.0, 0.0, 1.0);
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
    float blurredCaustic = original.r * weights[0];

    for (int i = 1; i < 5; i++) {
      vec2 offset = float(i) * u_delta;
      blurredCaustic += texture2D(u_texture, v_uv + offset).r * weights[i];
      blurredCaustic += texture2D(u_texture, v_uv - offset).r * weights[i];
    }

    gl_FragColor = vec4(blurredCaustic, original.gba);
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
  constructor(waterGeometry = new THREE.PlaneGeometry(2, 2, 128, 128), size = 512) {
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.scene = new THREE.Scene();
    this.target = new THREE.WebGLRenderTarget(size, size, { type: THREE.HalfFloatType });
    this.blurTarget = new THREE.WebGLRenderTarget(size, size, { type: THREE.HalfFloatType });

    this.material = new THREE.ShaderMaterial({
      uniforms: {
        u_waterTexture: { value: null },
        u_lightDir: { value: new THREE.Vector3(0, 1, 0) },
        u_poolHeight: { value: 1.0 },
      },
      vertexShader: causticsVertexShader,
      fragmentShader: causticsFragmentShader,
    });

    this.mesh = new THREE.Mesh(waterGeometry, this.material);
    this.scene.add(this.mesh);

    this.blurMaterial = new THREE.ShaderMaterial({
      uniforms: {
        u_texture: { value: null },
        u_delta: { value: new THREE.Vector2() },
      },
      vertexShader: blurVertexShader,
      fragmentShader: blurFragmentShader,
    });
    this.blurScene = new THREE.Scene();
    this.blurPlane = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.blurMaterial);
    this.blurScene.add(this.blurPlane);
  }

  update(renderer, waterTexture, lightDir) {
    const oldRenderTarget = renderer.getRenderTarget();
    const prevTone = renderer.toneMapping;
    renderer.toneMapping = THREE.NoToneMapping;

    // 1. Generate caustics (exact Water-Sim projection)
    this.material.uniforms.u_waterTexture.value = waterTexture;
    this.material.uniforms.u_lightDir.value.copy(lightDir).normalize();
    renderer.setRenderTarget(this.target);
    renderer.setClearColor(0x000000, 1.0);
    renderer.clear();
    renderer.render(this.scene, this.camera);

    // 2. Two-pass Gaussian blur
    this.blurMaterial.uniforms.u_texture.value = this.target.texture;
    this.blurMaterial.uniforms.u_delta.value.set(1.0 / this.target.width, 0.0);
    renderer.setRenderTarget(this.blurTarget);
    renderer.render(this.blurScene, this.camera);

    this.blurMaterial.uniforms.u_texture.value = this.blurTarget.texture;
    this.blurMaterial.uniforms.u_delta.value.set(0.0, 1.0 / this.target.height);
    renderer.setRenderTarget(this.target);
    renderer.render(this.blurScene, this.camera);

    renderer.setRenderTarget(oldRenderTarget);
    renderer.toneMapping = prevTone;
  }

  getTexture() {
    return this.target.texture;
  }

  dispose() {
    this.target.dispose();
    this.blurTarget.dispose();
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.blurPlane.geometry.dispose();
    this.blurMaterial.dispose();
  }
}

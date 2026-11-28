import * as THREE from 'three';

// =========================================================================
// GPGPU PING-PONG 2D WAVE SOLVER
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

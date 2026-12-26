import * as THREE from 'three';

/**
 * 共享火焰 / 尾焰材质与光晕贴图。
 * 用轻量片元着色器做纵向色温过渡、边缘柔化与高频扰动，
 * 比堆叠纯色圆锥更接近真实喷气尾焰与燃烧火焰，同时保持移动端帧率。
 */

let _glowTex = null;
export function glowTexture() {
  if (_glowTex) return _glowTex;
  const cv = document.createElement('canvas');
  cv.width = cv.height = 128;
  const c = cv.getContext('2d');
  const g = c.createRadialGradient(64, 64, 2, 64, 64, 62);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.18, 'rgba(255,244,210,0.92)');
  g.addColorStop(0.45, 'rgba(255,170,70,0.45)');
  g.addColorStop(0.78, 'rgba(255,90,20,0.12)');
  g.addColorStop(1, 'rgba(255,60,0,0)');
  c.fillStyle = g;
  c.fillRect(0, 0, 128, 128);
  _glowTex = new THREE.CanvasTexture(cv);
  _glowTex.colorSpace = THREE.SRGBColorSpace;
  return _glowTex;
}

let _smokeTex = null;
/** 柔和烟雾贴图：干扰弹 / 尾迹烟幕用少量精灵即可铺出浓密烟云 */
export function smokeTexture() {
  if (_smokeTex) return _smokeTex;
  const cv = document.createElement('canvas');
  cv.width = cv.height = 128;
  const c = cv.getContext('2d');
  const g = c.createRadialGradient(64, 64, 4, 64, 64, 62);
  g.addColorStop(0, 'rgba(255,255,255,0.95)');
  g.addColorStop(0.35, 'rgba(240,244,250,0.72)');
  g.addColorStop(0.72, 'rgba(215,222,232,0.28)');
  g.addColorStop(1, 'rgba(190,200,214,0)');
  c.fillStyle = g;
  c.fillRect(0, 0, 128, 128);
  _smokeTex = new THREE.CanvasTexture(cv);
  _smokeTex.colorSpace = THREE.SRGBColorSpace;
  return _smokeTex;
}

const FIRE_VERT = /* glsl */`
  varying vec2 vUv;
  varying vec3 vPos;
  void main() {
    vUv = uv;
    vPos = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const FIRE_FRAG = /* glsl */`
  uniform float uTime;
  uniform float uOpacity;
  uniform vec3 uHot;
  uniform vec3 uMid;
  uniform vec3 uCool;
  varying vec2 vUv;
  varying vec3 vPos;
  void main() {
    float y = clamp(vUv.y, 0.0, 1.0);
    // 沿火焰高度向上流动的湍流条纹
    float w1 = sin(y * 19.0 - uTime * 11.0 + vUv.x * 16.0) * 0.5 + 0.5;
    float w2 = sin(y * 37.0 - uTime * 19.0 - vUv.x * 27.0) * 0.5 + 0.5;
    float turb = mix(w1, w2, 0.45);
    // 根部饱满、尖端渐隐，边缘按圆周略柔化
    float base = smoothstep(0.0, 0.14, y);
    float tip = pow(1.0 - y, 0.85);
    float alpha = base * tip * (0.58 + 0.42 * turb) * uOpacity;
    vec3 col = mix(uHot, uMid, smoothstep(0.05, 0.42, y));
    col = mix(col, uCool, smoothstep(0.42, 0.96, y));
    col *= 0.92 + 0.24 * turb;
    gl_FragColor = vec4(col, alpha);
  }
`;

/**
 * 火焰舌材质：白黄焰心 → 橙焰 → 暗红焰尖，加色混合。
 * @param {object} opts { hot, mid, cool, opacity }
 */
export function createFireMaterial(opts = {}) {
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uOpacity: { value: opts.opacity ?? 0.9 },
      uHot: { value: new THREE.Color(opts.hot ?? '#fff2b2') },
      uMid: { value: new THREE.Color(opts.mid ?? '#ff8a1e') },
      uCool: { value: new THREE.Color(opts.cool ?? '#c92c0a') }
    },
    vertexShader: FIRE_VERT,
    fragmentShader: FIRE_FRAG,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
    toneMapped: false
  });
}

const JET_FRAG = /* glsl */`
  uniform float uTime;
  uniform float uPower;
  uniform float uBoost;
  uniform vec3 uHot;
  uniform vec3 uMid;
  uniform vec3 uCool;
  varying vec2 vUv;
  void main() {
    float y = clamp(vUv.y, 0.0, 1.0); // 0=喷口，1=尾尖
    // 高频燃烧脉动 + 沿轴向传播的激波条纹
    float rip = sin(y * 42.0 - uTime * 52.0) * 0.5 + 0.5;
    float rip2 = sin(y * 91.0 - uTime * 96.0 + vUv.x * 12.0) * 0.5 + 0.5;
    float flick = 0.80 + 0.14 * rip + 0.08 * rip2;
    float fade = pow(1.0 - y, 1.25) * smoothstep(0.0, 0.06, y);
    // 加力时激波菱形更明显
    float diamond = uBoost * pow(max(0.0, sin(y * 26.0 - uTime * 6.0)), 8.0) * 0.35;
    vec3 col = mix(uHot, uMid, smoothstep(0.02, 0.45, y));
    col = mix(col, uCool, smoothstep(0.45, 0.95, y));
    col *= (1.05 + uPower * 0.55 + diamond);
    float alpha = fade * (0.22 + 0.72 * uPower) * flick;
    gl_FragColor = vec4(col, alpha);
  }
`;

/**
 * 喷气发动机尾焰材质：白热焰心 → 琥珀/蓝焰外焰，带高频脉动与激波菱形。
 */
export function createJetMaterial(opts = {}) {
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uPower: { value: 0 },
      uBoost: { value: 0 },
      uHot: { value: new THREE.Color(opts.hot ?? '#fff7df') },
      uMid: { value: new THREE.Color(opts.mid ?? '#ff9a32') },
      uCool: { value: new THREE.Color(opts.cool ?? '#c83a12') }
    },
    vertexShader: FIRE_VERT,
    fragmentShader: JET_FRAG,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
    toneMapped: false
  });
}

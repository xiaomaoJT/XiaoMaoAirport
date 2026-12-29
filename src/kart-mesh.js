import * as THREE from 'three';

/** 程序化 Q 版卡通飞车：圆润车身、大轮、尾翼、赛车手头盔与双喷口（原创建模，无第三方依赖） */
export function buildKartMesh(cfg) {
  const g = new THREE.Group();
  const neon = cfg.kartStyle === 'neon';
  const paint = new THREE.MeshStandardMaterial({ color: cfg.color, roughness: 0.28, metalness: 0.26 });
  const trim = new THREE.MeshStandardMaterial({ color: cfg.cabin, roughness: 0.32, metalness: 0.2 });
  const dark = new THREE.MeshStandardMaterial({ color: '#1b212b', roughness: 0.85 });
  const glass = new THREE.MeshStandardMaterial({ color: '#8fd7ff', roughness: 0.12, metalness: 0.55, transparent: true, opacity: 0.7 });
  const glow = new THREE.MeshBasicMaterial({ color: neon ? '#ff5fa2' : '#ffd24d', toneMapped: false });

  const body = new THREE.Mesh(new THREE.BoxGeometry(2.6, 0.72, 5.0), paint);
  body.position.y = 0.92; body.castShadow = true; g.add(body);
  const nose = new THREE.Mesh(new THREE.BoxGeometry(2.1, 0.46, 1.6), paint);
  nose.position.set(0, 0.78, -2.6); nose.castShadow = true; g.add(nose);
  const stripe = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.04, 5.3), trim);
  stripe.position.set(0, 1.30, -0.25); g.add(stripe);
  const seat = new THREE.Mesh(new THREE.BoxGeometry(1.7, 0.75, 1.5), trim);
  seat.position.set(0, 1.52, 0.55); g.add(seat);
  const helmet = new THREE.Mesh(new THREE.SphereGeometry(0.55, 14, 10), paint);
  helmet.position.set(0, 2.22, 0.35); helmet.castShadow = true; g.add(helmet);
  const visor = new THREE.Mesh(new THREE.SphereGeometry(0.42, 12, 8, 0, Math.PI * 2, 0.9, 0.7), glass);
  visor.position.set(0, 2.24, 0.02); g.add(visor);
  const wing = new THREE.Mesh(new THREE.BoxGeometry(2.9, 0.16, 0.72), trim);
  wing.position.set(0, 1.95, 2.3); wing.castShadow = true; g.add(wing);
  for (const s of [-1, 1]) {
    const stay = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.72, 0.2), trim);
    stay.position.set(s * 0.95, 1.58, 2.3); g.add(stay);
    const pipe = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.24, 0.65, 8), glow);
    pipe.rotation.x = Math.PI / 2; pipe.position.set(s * 0.62, 0.95, 2.75); g.add(pipe);
    const lamp = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.22, 0.1), glow);
    lamp.position.set(s * 0.75, 0.88, -3.38); g.add(lamp);
  }
  const wheelGeo = new THREE.CylinderGeometry(0.62, 0.62, 0.5, 14);
  const hubGeo = new THREE.CylinderGeometry(0.28, 0.28, 0.54, 10);
  for (const wx of [-1.42, 1.42]) for (const wz of [-1.65, 1.65]) {
    const w = new THREE.Mesh(wheelGeo, dark);
    w.rotation.z = Math.PI / 2; w.position.set(wx, 0.62, wz); w.castShadow = true; g.add(w);
    const h = new THREE.Mesh(hubGeo, glow);
    h.rotation.z = Math.PI / 2; h.position.set(wx, 0.62, wz); g.add(h);
  }
  return g;
}

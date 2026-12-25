import * as THREE from 'three';

/**
 * 汽车库防空战车的可见武器塔：
 *  - missile：4 联装倾斜发射架 + 火控雷达
 *  - gun：双管高射机枪炮塔 + 瞄准镜
 * 与敌军防空车保持同一套视觉语言，挂在归一化 GLB 底盘货箱上方。
 * 约定：车头朝 -Z，turret.rotation.y 控制水平瞄准，pitchPivot.rotation.x 控制仰角。
 */
export function buildVehicleTurret(kind, y = 5.4, z = 1.2) {
  const turret = new THREE.Group();
  turret.name = `${kind}-turret`;
  turret.position.set(0, y, z);

  const metal = new THREE.MeshStandardMaterial({ color: '#68746a', roughness: 0.48, metalness: 0.58 });
  const dark = new THREE.MeshStandardMaterial({ color: '#242b28', roughness: 0.72, metalness: 0.42 });
  const olive = new THREE.MeshStandardMaterial({ color: '#4f5e43', roughness: 0.72, metalness: 0.16 });
  const red = new THREE.MeshStandardMaterial({
    color: '#d94b3d', roughness: 0.42, metalness: 0.28, emissive: '#5a1008', emissiveIntensity: 0.35
  });
  const glass = new THREE.MeshStandardMaterial({
    color: '#7fd4ff', roughness: 0.18, metalness: 0.6, emissive: '#123c52', emissiveIntensity: 0.5
  });

  const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.56, 0.74, 1.0, 12), metal);
  mast.position.y = -0.5; mast.castShadow = true; turret.add(mast);
  const base = new THREE.Mesh(new THREE.CylinderGeometry(1.18, 1.32, 0.36, 12), olive);
  base.position.y = -0.12; base.castShadow = true; turret.add(base);

  const pitchPivot = new THREE.Group();
  turret.add(pitchPivot);

  if (kind === 'missile') {
    const rack = new THREE.Group();
    rack.rotation.x = 0.42;
    const frame = new THREE.Mesh(new THREE.BoxGeometry(1.95, 1.12, 0.42), metal);
    frame.position.set(0, 0.44, 0.15); frame.castShadow = true; rack.add(frame);
    for (const x of [-0.62, 0.62]) {
      for (const yy of [0.18, 0.74]) {
        const tube = new THREE.Mesh(new THREE.CylinderGeometry(0.19, 0.19, 2.9, 10), metal);
        tube.rotation.x = Math.PI / 2; tube.position.set(x, yy, -0.95); tube.castShadow = true; rack.add(tube);
        const tip = new THREE.Mesh(new THREE.ConeGeometry(0.2, 0.44, 10), red);
        tip.rotation.x = -Math.PI / 2; tip.position.set(x, yy, -2.56); rack.add(tip);
      }
    }
    pitchPivot.add(rack);
    const dish = new THREE.Mesh(new THREE.CylinderGeometry(0.56, 0.12, 0.26, 12), metal);
    dish.position.set(0.88, 1.32, 0.85); dish.rotation.x = 0.65; pitchPivot.add(dish);
    turret.userData.muzzleLocal = new THREE.Vector3(0, 1.2, -2.5);
  } else {
    const housing = new THREE.Mesh(new THREE.BoxGeometry(1.38, 0.76, 1.5), olive);
    housing.position.set(0, 0.36, 0.05); housing.castShadow = true; pitchPivot.add(housing);
    for (const x of [-0.29, 0.29]) {
      const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.10, 0.12, 3.0, 10), dark);
      barrel.rotation.x = Math.PI / 2; barrel.position.set(x, 0.40, -2.05); barrel.castShadow = true; pitchPivot.add(barrel);
      const tip = new THREE.Mesh(new THREE.CylinderGeometry(0.145, 0.145, 0.32, 10), metal);
      tip.rotation.x = Math.PI / 2; tip.position.set(x, 0.40, -3.50); pitchPivot.add(tip);
    }
    const sight = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.26, 0.32), glass);
    sight.position.set(0, 0.92, -0.38); pitchPivot.add(sight);
    turret.userData.muzzleLocal = new THREE.Vector3(0, 0.40, -3.5);
  }

  const beacon = new THREE.Mesh(
    new THREE.SphereGeometry(0.17, 10, 8),
    new THREE.MeshBasicMaterial({ color: '#ff5252' })
  );
  beacon.position.set(0, 1.22, 0.62); turret.add(beacon);

  turret.userData.pitchPivot = pitchPivot;
  turret.userData.kind = kind;
  return turret;
}

/** 把武器塔挂到已归一化 GLB 底盘上，并记录炮口局部坐标 */
export function attachVehicleTurret(car, v) {
  if (!v?.weapon) return null;
  // 防御：normalizeProp 返回的是带缩放/平移的 wrapper，炮塔不能挂在它内部，
  // 否则炮塔坐标会被二次缩放并漂离车体；自动套一层未缩放的宿主容器
  let host = car;
  if (Math.abs(car.scale.x - 1) > 1e-3 || Math.abs(car.scale.y - 1) > 1e-3 || Math.abs(car.scale.z - 1) > 1e-3) {
    host = new THREE.Group();
    host.name = `${v.id}-turret-host`;
    car.parent?.add(host);
    host.add(car);
  }
  // 抬到归一化 GLB 车顶之上（导弹车货箱高 5.23m / 机枪车 5.0m），
  // 导弹发射架放在货箱后缘，跟拍镜头从后方也能一眼看到四联发射筒
  const y = v.weapon === 'missile' ? 6.1 : 5.65;
  const z = v.weapon === 'missile' ? 2.7 : 0.2;
  const turret = buildVehicleTurret(v.weapon, y, z);
  host.add(turret);
  host.userData.turret = turret;
  host.userData.muzzleLocal = turret.userData.muzzleLocal.clone().add(new THREE.Vector3(0, y, z));
  return turret;
}

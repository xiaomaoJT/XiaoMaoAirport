import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';

/**
 * 统一 GLTFLoader：启用 Meshopt 解码。
 * 资产构建时使用 @gltf-transform/cli --compress meshopt，体积约降 80%，
 * 解码速度比 Draco 快，iPad 上切换机型更利落。
 */
export function createGLTFLoader() {
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  return loader;
}

const sharedLoader = createGLTFLoader();
const glbCache = new Map();

/** 统一 GLB 加载（带场景缓存与 Meshopt 解码），返回克隆场景 */
export function loadGLB(url) {
  if (!glbCache.has(url)) {
    glbCache.set(url, sharedLoader.loadAsync(url).then(g => g.scene));
  }
  return glbCache.get(url).then(scene => scene.clone(true));
}

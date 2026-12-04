/**
 * Cargador de modelos 3D para Drawi (GLB, GLTF, FBX con animación, OBJ, PLY, USDZ/USD).
 *
 * Inspirado en el pipeline de modelos de `inre`: usa los loaders oficiales de
 * `three/examples/jsm/loaders/*`, normaliza el tamaño y apoya la base del modelo
 * sobre el suelo (Y = 0) para que quede inmediatamente usable con el Gizmo y con
 * el modo de dibujo sobre superficie.
 */

import * as THREE from "three";

export interface LoadedModelAsset {
  id: string;
  name: string;
  ext: string;
  root: THREE.Group;
  clips: THREE.AnimationClip[];
}

export const SUPPORTED_MODEL_EXTS = new Set(["glb", "gltf", "fbx", "obj", "ply", "usdz", "usd"]);

export const SUPPORTED_MODEL_ACCEPT = ".glb,.gltf,.fbx,.obj,.ply,.usdz,.usd";

const MODEL_REGISTRY = new Map<string, LoadedModelAsset>();

export const isSupportedModelFile = (fileName: string): boolean => {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
  return SUPPORTED_MODEL_EXTS.has(ext);
};

export const getLoadedModel = (id: string | undefined): LoadedModelAsset | null =>
  id ? MODEL_REGISTRY.get(id) ?? null : null;

export const registerLoadedModel = (asset: LoadedModelAsset): void => {
  MODEL_REGISTRY.set(asset.id, asset);
};

/**
 * Normaliza un objeto cargado para que quepa en ~150 unidades de mundo,
 * centrado en X/Z y apoyado sobre Y = 0, y habilita sombras PBR en sus mallas.
 */
const normalizeLoadedRoot = (raw: THREE.Object3D): THREE.Group => {
  const wrapper = new THREE.Group();
  wrapper.add(raw);
  wrapper.updateMatrixWorld(true);

  const box = new THREE.Box3().setFromObject(raw);
  if (!box.isEmpty()) {
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(center);
    const maxDim = Math.max(size.x, size.y, size.z, 1e-4);
    const scale = 150 / maxDim;
    raw.scale.multiplyScalar(scale);
    raw.position.set(
      raw.position.x - center.x * scale,
      raw.position.y - box.min.y * scale,
      raw.position.z - center.z * scale,
    );
  }

  raw.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    if (mesh.material) {
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        if ("side" in m) (m as THREE.Material).side = THREE.DoubleSide;
      }
    }
  });

  wrapper.updateMatrixWorld(true);
  return wrapper;
};

/** Carga un archivo 3D local (GLB, GLTF, FBX, OBJ, PLY, USDZ/USD) y lo registra. */
export const loadModelFile = async (file: File): Promise<LoadedModelAsset> => {
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  if (!SUPPORTED_MODEL_EXTS.has(ext)) {
    throw new Error(`Formato 3D no soportado: .${ext || "?"}`);
  }

  const baseName = file.name.replace(/\.[^.]+$/, "") || "Modelo 3D";
  const url = URL.createObjectURL(file);
  let raw: THREE.Object3D;
  let clips: THREE.AnimationClip[] = [];

  try {
    if (ext === "glb" || ext === "gltf") {
      const [{ GLTFLoader }, { DRACOLoader }] = await Promise.all([
        import("three/examples/jsm/loaders/GLTFLoader.js"),
        import("three/examples/jsm/loaders/DRACOLoader.js"),
      ]);
      const loader = new GLTFLoader();
      const draco = new DRACOLoader();
      draco.setDecoderPath("https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/libs/draco/gltf/");
      loader.setDRACOLoader(draco);
      try {
        const gltf = await loader.loadAsync(url);
        raw = gltf.scene;
        clips = gltf.animations ?? [];
      } finally {
        draco.dispose();
      }
    } else if (ext === "fbx") {
      const { FBXLoader } = await import("three/examples/jsm/loaders/FBXLoader.js");
      const loader = new FBXLoader();
      const group = await loader.loadAsync(url);
      raw = group;
      clips = group.animations ?? [];
    } else if (ext === "obj") {
      const { OBJLoader } = await import("three/examples/jsm/loaders/OBJLoader.js");
      const loader = new OBJLoader();
      const group = await loader.loadAsync(url);
      group.traverse((child) => {
        const mesh = child as THREE.Mesh;
        if (mesh.isMesh && !mesh.material) {
          mesh.material = new THREE.MeshStandardMaterial({
            color: 0xaab8cc,
            roughness: 0.55,
            metalness: 0.05,
            side: THREE.DoubleSide,
          });
        }
      });
      raw = group;
    } else if (ext === "ply") {
      const { PLYLoader } = await import("three/examples/jsm/loaders/PLYLoader.js");
      const loader = new PLYLoader();
      const geo = await loader.loadAsync(url);
      geo.computeVertexNormals();
      const hasColor = Boolean(geo.getAttribute("color"));
      const mat = new THREE.MeshStandardMaterial({
        color: hasColor ? 0xffffff : 0xaab8cc,
        vertexColors: hasColor,
        roughness: 0.55,
        metalness: 0.05,
        side: THREE.DoubleSide,
      });
      raw = new THREE.Mesh(geo, mat);
    } else if (ext === "usdz" || ext === "usd") {
      const { USDZLoader } = await import("three/examples/jsm/loaders/USDZLoader.js");
      const loader = new USDZLoader();
      const group = await loader.loadAsync(url);
      raw = group;
    } else {
      throw new Error(`Formato 3D no soportado: .${ext}`);
    }
  } finally {
    URL.revokeObjectURL(url);
  }

  const root = normalizeLoadedRoot(raw);
  const id = `mdl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const asset: LoadedModelAsset = { id, name: baseName, ext, root, clips };
  registerLoadedModel(asset);
  return asset;
};

/**
 * Persistencia local de salas colaborativas usando IndexedDB.
 *
 * Cero almacenamiento en la nube: el navegador de cada participante guarda
 * automáticamente una copia local del lienzo por sala, sin los límites de
 * tamaño (~5 MB) de localStorage.
 */

const DB_NAME = "drawi-collab-db";
const STORE_NAME = "rooms";
const DB_VERSION = 1;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB error"));
  });
}

export async function saveRoomLocal(roomId: string, snapshotJson: string): Promise<void> {
  if (typeof indexedDB === "undefined" || !roomId) return;
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put({ json: snapshotJson, updatedAt: Date.now() }, roomId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Modo privado o cuota llena
  }
}

export async function loadRoomLocal(roomId: string): Promise<string | null> {
  if (typeof indexedDB === "undefined" || !roomId) return null;
  try {
    const db = await openDb();
    const record = await new Promise<{ json?: string } | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(roomId);
      req.onsuccess = () => resolve(req.result as { json?: string } | undefined);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return typeof record?.json === "string" ? record.json : null;
  } catch {
    return null;
  }
}

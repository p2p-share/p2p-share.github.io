import type { RoomRecord } from "../types";

// Retain the legacy storage name so the product rename does not erase existing rooms.
const DB_NAME = "sharecode";
const DB_VERSION = 4;

export type StoredTransferState = {
  key: string;
  roomId: string;
  transferId: string;
  fileId: string;
  name: string;
  type: string;
  size: number;
  provider: string;
  chunkSize: number;
  totalChunks: number;
  expectedIndex: number;
  receivedBytes: number;
  chunkDigests: string[];
  updatedAt: number;
  fileHandle?: FileSystemFileHandle;
};

type StoredFileRecord = { blob?: Blob };
type StoredChunkRecord = { key: string; index: number; bytes: Uint8Array };

export type StoredSnapshot = {
  key: string;
  roomId: string;
  snapshotId: string;
  name: string;
  payload: string;
  iv?: string;
  createdAt: number;
};

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("rooms")) db.createObjectStore("rooms", { keyPath: "roomId" });
      if (!db.objectStoreNames.contains("files")) db.createObjectStore("files", { keyPath: "key" });
      if (!db.objectStoreNames.contains("chunks")) {
        db.createObjectStore("chunks", { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains("transfers")) {
        const transfers = db.createObjectStore("transfers", { keyPath: "key" });
        transfers.createIndex("roomId", "roomId", { unique: false });
        transfers.createIndex("roomTransfer", "roomTransfer", { unique: true });
      }
      if (!db.objectStoreNames.contains("snapshots")) {
        const snapshots = db.createObjectStore("snapshots", { keyPath: "key" });
        snapshots.createIndex("roomId", "roomId", { unique: false });
      }
      const chunks = request.transaction?.objectStore("chunks");
      if (chunks && !chunks.indexNames.contains("roomTransfer")) {
        chunks.createIndex("roomTransfer", "roomTransfer", { unique: false });
        // Backfill records created by version 1 so they remain resumable after
        // the indexed schema upgrade.
        const cursorRequest = chunks.openCursor();
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (!cursor) return;
          const value = cursor.value as { roomId?: string; transferId?: string; roomTransfer?: string };
          if (!value.roomTransfer && value.roomId && value.transferId) {
            cursor.update({ ...value, roomTransfer: `${value.roomId}:${value.transferId}` });
          }
          cursor.continue();
        };
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function getRoom(roomId: string): Promise<RoomRecord | undefined> {
  const db = await openDb();
  return requestResult(db.transaction("rooms", "readonly").objectStore("rooms").get(roomId));
}

export async function putRoom(room: RoomRecord): Promise<void> {
  const db = await openDb();
  await requestResult(db.transaction("rooms", "readwrite").objectStore("rooms").put(room));
}

export async function putFile(roomId: string, fileId: string, blob: Blob): Promise<void> {
  try {
    const db = await openDb();
    await requestResult(
      db.transaction("files", "readwrite").objectStore("files").put({
        key: `${roomId}:${fileId}`,
        roomId,
        fileId,
        blob,
      }),
    );
  } catch (error) {
    console.warn("[p2p-share] IndexedDB putFile bypassed:", error);
  }
}

export async function getFile(roomId: string, fileId: string): Promise<Blob | undefined> {
  try {
    const db = await openDb();
    const result = await requestResult<StoredFileRecord | undefined>(
      db.transaction("files", "readonly").objectStore("files").get(`${roomId}:${fileId}`),
    );
    return result?.blob;
  } catch (error) {
    console.warn("[p2p-share] IndexedDB getFile bypassed:", error);
    return undefined;
  }
}

export async function deleteFile(roomId: string, fileId: string): Promise<void> {
  try {
    const db = await openDb();
    await requestResult(
      db.transaction("files", "readwrite").objectStore("files").delete(`${roomId}:${fileId}`),
    );
  } catch (error) {
    console.warn("[p2p-share] IndexedDB deleteFile bypassed:", error);
  }
}

export async function putChunk(
  roomId: string,
  transferId: string,
  index: number,
  bytes: Uint8Array,
): Promise<void> {
  try {
    const db = await openDb();
    await requestResult(
      db.transaction("chunks", "readwrite").objectStore("chunks").put({
        key: `${roomId}:${transferId}:${index.toString().padStart(8, "0")}`,
        roomId,
        transferId,
        roomTransfer: `${roomId}:${transferId}`,
        index,
        bytes,
      }),
    );
  } catch (error) {
    console.warn("[p2p-share] IndexedDB putChunk bypassed:", error);
  }
}

export async function finishChunks(
  roomId: string,
  transferId: string,
  fileId: string,
  type: string,
): Promise<Blob> {
  const db = await openDb();
  const store = db.transaction("chunks", "readonly").objectStore("chunks");
  const matching = await requestResult<StoredChunkRecord[]>(
    store.index("roomTransfer").getAll(`${roomId}:${transferId}`),
  );
  matching.sort((a, b) => a.index - b.index);
  const blob = new Blob(
    matching.map((entry) => entry.bytes),
    { type },
  );
  await putFile(roomId, fileId, blob);
  const tx = db.transaction("chunks", "readwrite");
  for (const entry of matching) tx.objectStore("chunks").delete(entry.key);
  return blob;
}

export async function deleteTransferChunks(roomId: string, transferId: string): Promise<void> {
  try {
    const db = await openDb();
    const transaction = db.transaction("chunks", "readwrite");
    const store = transaction.objectStore("chunks");
    const keys = await requestResult<IDBValidKey[]>(
      store.index("roomTransfer").getAllKeys(`${roomId}:${transferId}`),
    );
    keys.forEach((key) => store.delete(key));
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error || new Error("IndexedDB cleanup was aborted."));
    });
  } catch (error) {
    console.warn("[p2p-share] deleteTransferChunks bypassed:", error);
  }
}

export async function putTransferState(state: Omit<StoredTransferState, "key">): Promise<void> {
  try {
    const db = await openDb();
    await requestResult(
      db.transaction("transfers", "readwrite").objectStore("transfers").put({
        ...state,
        key: `${state.roomId}:${state.transferId}`,
        roomTransfer: `${state.roomId}:${state.transferId}`,
      }),
    );
  } catch (error) {
    console.warn("[p2p-share] putTransferState bypassed:", error);
  }
}

export async function getTransferStates(roomId: string): Promise<StoredTransferState[]> {
  try {
    const db = await openDb();
    return await requestResult<StoredTransferState[]>(
      db.transaction("transfers", "readonly").objectStore("transfers").index("roomId").getAll(roomId),
    );
  } catch (error) {
    console.warn("[p2p-share] getTransferStates bypassed:", error);
    return [];
  }
}

export async function deleteTransferState(roomId: string, transferId: string): Promise<void> {
  try {
    const db = await openDb();
    await requestResult(
      db.transaction("transfers", "readwrite").objectStore("transfers").delete(`${roomId}:${transferId}`),
    );
  } catch (error) {
    console.warn("[p2p-share] deleteTransferState bypassed:", error);
  }
}

export async function putSnapshot(snapshot: Omit<StoredSnapshot, "key">): Promise<void> {
  const db = await openDb();
  await requestResult(
    db.transaction("snapshots", "readwrite").objectStore("snapshots").put({
      ...snapshot,
      key: `${snapshot.roomId}:${snapshot.snapshotId}`,
    }),
  );
}

export async function getSnapshots(roomId: string): Promise<StoredSnapshot[]> {
  const db = await openDb();
  return requestResult<StoredSnapshot[]>(
    db.transaction("snapshots", "readonly").objectStore("snapshots").index("roomId").getAll(roomId),
  );
}

export async function deleteRoom(roomId: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(["rooms", "files", "chunks", "transfers", "snapshots"], "readwrite");
  tx.objectStore("rooms").delete(roomId);
  for (const storeName of ["files", "chunks", "transfers", "snapshots"]) {
    const store = tx.objectStore(storeName);
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (cursor.value.roomId === roomId) cursor.delete();
      cursor.continue();
    };
  }
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

import { useCallback, useEffect, useRef, useState } from "react";
import * as Y from "yjs";
import { CrossTabCoordinator, mergeRecentProject, type RecentProject } from "../lib/crossTab";
import { encryptBytes } from "../lib/crypto";
import { putRoom } from "../lib/db";
import { bytesToBase64 } from "../lib/encoding";
import type { PeerMesh } from "../lib/mesh";

const STREAM_IMPORT_ORIGIN = "stream-import";

export type PersistentRoomSession = {
  roomId: string;
  doc: Y.Doc;
  meta: Y.Map<unknown>;
  mesh: PeerMesh;
  key?: CryptoKey;
  locked: boolean;
  salt?: string;
  tabs: CrossTabCoordinator;
};

export function useRoomPersistence({
  session,
  recovery,
  isImporting,
  onRedraw,
  onSnippet,
  onToast,
}: {
  session?: PersistentRoomSession;
  recovery: boolean;
  isImporting: () => boolean;
  onRedraw: () => void;
  onSnippet: (project: { name: string; language: string; content: string }) => void;
  onToast: (message: string) => void;
}) {
  const [otherTabs, setOtherTabs] = useState(0);
  const [saveLeader, setSaveLeader] = useState(true);
  const saveTimer = useRef<number | undefined>(undefined);
  const saveMaxTimer = useRef<number | undefined>(undefined);
  const persistInFlight = useRef<Promise<void> | undefined>(undefined);
  const onRedrawRef = useRef(onRedraw);
  const onSnippetRef = useRef(onSnippet);
  const onToastRef = useRef(onToast);
  onRedrawRef.current = onRedraw;
  onSnippetRef.current = onSnippet;
  onToastRef.current = onToast;

  const persist = useCallback(async (current = session) => {
    if (!current || !recovery || !current.tabs.isLeader) return;
    if (persistInFlight.current) return persistInFlight.current;
    const operation = (async () => {
      const update = Y.encodeStateAsUpdate(current.doc);
      const cipher = await encryptBytes(update, current.key);
      await putRoom({
        roomId: current.roomId,
        name: String(current.meta.get("name") || "untitled"),
        language: String(current.meta.get("language") || "text"),
        locked: current.locked,
        salt: current.salt,
        ...cipher,
        modifiedAt: Date.now(),
      });
      if (saveMaxTimer.current) {
        window.clearTimeout(saveMaxTimer.current);
        saveMaxTimer.current = undefined;
      }
    })();
    const trackedRef: { value?: Promise<void> } = {};
    const tracked = operation.finally(() => {
      if (persistInFlight.current === trackedRef.value) persistInFlight.current = undefined;
    });
    trackedRef.value = tracked;
    persistInFlight.current = tracked;
    return tracked;
  }, [recovery, session]);

  useEffect(() => {
    if (!session) return;
    const scheduleSave = (update: Uint8Array, origin: unknown) => {
      onRedrawRef.current();
      if (origin !== "remote" && origin !== "cross-tab" && origin !== STREAM_IMPORT_ORIGIN) {
        void session.mesh.send({ type: "y-update", update: bytesToBase64(update) });
      }
      if (origin !== "cross-tab") session.tabs.sendUpdate(update);
      const recent: RecentProject = {
        roomId: session.roomId,
        name: String((session.meta.get("projectManifest") as { name?: string } | undefined)?.name || session.meta.get("name") || "untitled"),
        modifiedAt: Date.now(),
      };
      mergeRecentProject(recent);
      session.tabs.announceRecent(recent);
      if (!isImporting()) {
        if (saveTimer.current) window.clearTimeout(saveTimer.current);
        saveTimer.current = window.setTimeout(() => void persist(session), 350);
        if (!saveMaxTimer.current) {
          saveMaxTimer.current = window.setTimeout(() => {
            saveMaxTimer.current = undefined;
            void persist(session);
          }, 5_000);
        }
      }
    };
    session.doc.on("update", scheduleSave);
    const redraw = onRedrawRef.current;
    const files = session.doc.getMap("files");
    files.observe(redraw);
    const offTabs = session.tabs.on("tabs", (event) => {
      setOtherTabs(event.detail.count);
      setSaveLeader(event.detail.leader);
    });
    const offTabUpdate = session.tabs.on("update", (event) => Y.applyUpdate(session.doc, event.detail, "cross-tab"));
    const offSnippet = session.tabs.on("snippet", (event) => {
      onSnippetRef.current(event.detail);
      onToastRef.current(`Received ${event.detail.name} from another tab`);
    });
    const offRecent = session.tabs.on("recent", (event) => { mergeRecentProject(event.detail); });
    const offAppUpdate = session.tabs.on("app-update", (event) => onToastRef.current(`p2p-share ${event.detail} is ready in another tab. Reload to update.`));
    void persist(session);
    return () => {
      session.doc.off("update", scheduleSave);
      files.unobserve(redraw);
      offTabs();
      offTabUpdate();
      offSnippet();
      offRecent();
      offAppUpdate();
      if (saveTimer.current) window.clearTimeout(saveTimer.current);
      if (saveMaxTimer.current) window.clearTimeout(saveMaxTimer.current);
    };
  }, [isImporting, persist, session]);

  const cancelPendingSave = useCallback(() => {
    if (saveTimer.current) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = undefined;
    }
    if (saveMaxTimer.current) {
      window.clearTimeout(saveMaxTimer.current);
      saveMaxTimer.current = undefined;
    }
  }, []);

  return { persist, otherTabs, saveLeader, cancelPendingSave };
}

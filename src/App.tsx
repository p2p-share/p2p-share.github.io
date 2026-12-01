import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from "react";
import * as Y from "yjs";
import { ActivityPanel } from "./components/ActivityPanel";
import { CallPanel } from "./components/CallPanel";
import { ChatPanel } from "./components/ChatPanel";
import { CodeEditor, languages } from "./components/CodeEditor";
import { CodeFileTabs } from "./components/CodeFileTabs";
import { Dialog } from "./components/Dialog";
import { FilesPanel } from "./components/FilesPanel";
import { FilePreviewDialog } from "./components/FilePreviewDialog";
import { Icon } from "./components/Icons";
import { LanguagePicker } from "./components/LanguagePicker";
import { LandingPage } from "./components/LandingPage";
import { ShareDialog } from "./components/ShareDialog";
import { ReviewPanel } from "./components/ReviewPanel";
import { PublishPanel } from "./components/PublishPanel";
import { ProjectPanel } from "./components/ProjectPanel";
import { CommandPalette, type Command } from "./components/CommandPalette";
import { analyzeCode, formatCode } from "./lib/analysis";
import {
  ACCENT_THEMES,
  APP_THEMES,
  EDITOR_THEMES,
  storedAccentChoice,
  storedChoice,
  type AccentTheme,
  type AppTheme,
  type EditorThemeMode,
} from "./lib/appearance";
import { CrossTabCoordinator } from "./lib/crossTab";
import { createSalt, decryptBytes, deriveRoomKey, encryptBytes } from "./lib/crypto";
import { deleteFile, deleteRoom, deleteTransferChunks, deleteTransferState, finishChunks, getFile, getRoom, getSnapshots, getTransferStates, putChunk, putFile, putSnapshot, putTransferState } from "./lib/db";
import { detectLanguage, documentFilename, documentStats, downloadText, filenameForLanguage, languageFromFilename } from "./lib/document";
import { callTracks, mediaCaptureMessage } from "./lib/callMedia";
import { streamUtf8Blob, type StreamImportProgress } from "./lib/largeImport";
import {
  downloadProjectZip,
  importProjectZip,
  isProbablyBinary,
  materializeProject,
  MAX_PROJECT_FILES,
  MAX_PROJECT_SIZE,
  readTextProjectFile,
  sanitizeProjectPath,
  type ImportCandidate,
} from "./lib/project";
import { base64ToBytes, bytesToBase64 } from "./lib/encoding";
import {
  chunkDigest,
  createTransferKey,
  DEFAULT_TRANSFER_CHUNK_SIZE,
  MAX_TRANSFER_CHUNK_SIZE,
  decryptTransferChunk,
  encryptTransferChunk,
  exportTransferKey,
  importTransferKey,
  streamBlobChunks,
  transferDigest,
} from "./lib/fileTransfer";
import {
  MAX_BUFFERED_DOWNLOAD_SIZE,
  expectedTransferChunks,
  sharedFileSizeError,
} from "./lib/fileLimits";
import { inspectInvite, PeerMesh } from "./lib/mesh";
import { FirebaseSignaling, getFirebaseRoomSecurity, type FirebaseRoomSecurity } from "./lib/firebaseSignaling";
import { requiresDisplayName } from "./lib/identity";
import { loadIceServers } from "./lib/ice";
import { emptyRunResult, runBrowserCode } from "./lib/runner";
import type { InviteToken } from "./lib/signaling";
import { useRoomPersistence } from "./hooks/useRoomPersistence";

const RunnerPanel = lazy(() => import("./components/RunnerPanel").then(({ RunnerPanel: panel }) => ({ default: panel })));
const WorkbenchPanel = lazy(() => import("./components/WorkbenchPanel").then(({ WorkbenchPanel: panel }) => ({ default: panel })));
import type { AccessMode, AnalysisReport, ChatMessage, CodeFileMeta, EditAccessRequest, PeerActivity, Presence, ProjectManifest, ReviewEntry, RoomAnnouncement, RoomRecord, RunResult, SharedFile, Transfer, VersionLog } from "./types";

type Session = {
  roomId: string;
  doc: Y.Doc;
  text: Y.Text;
  meta: Y.Map<unknown>;
  files: Y.Map<SharedFile>;
  messages: Y.Array<ChatMessage>;
  logs: Y.Array<VersionLog>;
  runner: Y.Map<unknown>;
  codeFiles: Y.Map<Y.Text>;
  codeFileMeta: Y.Map<CodeFileMeta>;
  reviews: Y.Array<ReviewEntry>;
  description: Y.Text;
  mesh: PeerMesh;
  key?: CryptoKey;
  locked: boolean;
  salt?: string;
  tabs: CrossTabCoordinator;
  signaling: FirebaseSignaling;
  owner: boolean;
};

type BootState = {
  roomId: string;
  record?: RoomRecord;
  invite?: InviteToken;
  inviteToken?: string;
  access?: AccessMode;
  firebaseSecurity?: FirebaseRoomSecurity;
  owner?: boolean;
};

type ConnectionLog = {
  id: string;
  timestamp: number;
  level: "info" | "success" | "error";
  message: string;
};

type IncomingSink = {
  file: SharedFile;
  transferId: string;
  writable?: WritableFileLike;
  chain: Promise<void>;
  key?: CryptoKey;
  chunkDigests: string[];
  expectedIndex: number;
  receivedBytes: number;
  expectedChunks?: number;
  chunkSize?: number;
  fileHandle?: FileHandleLike;
  lastProgressAt: number;
  startedAt: number;
  bufferedChunks?: Uint8Array[];
};

type WritableFileLike = {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
  seek?(position: number): Promise<void>;
};

type FileHandleLike = {
  queryPermission?: (descriptor?: { mode?: "read" | "readwrite" }) => Promise<PermissionState>;
  requestPermission?: (descriptor?: { mode?: "read" | "readwrite" }) => Promise<PermissionState>;
  createWritable(): Promise<WritableFileLike>;
};

type FileSystemEntryLike = {
  isFile?: boolean;
  isDirectory?: boolean;
  name?: string;
  file?: (resolve: (file: File) => void, reject: (error: unknown) => void) => void;
  createReader?: () => {
    readEntries(resolve: (entries: FileSystemEntryLike[]) => void, reject: (error: unknown) => void): void;
  };
};

type FileSystemPickerWindow = Window & {
  showSaveFilePicker?: (options?: { suggestedName?: string }) => Promise<{
    createWritable(): Promise<WritableFileLike>;
  }>;
};

type InstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};

type WakeLockSentinelLike = EventTarget & {
  released: boolean;
  release(): Promise<void>;
};

type WorkspacePanel = "project" | "files" | "workbench" | "runner" | "activity" | "review" | "chat" | "publish";

const MAX_EDITOR_FILE_SIZE = 512 * 1024 ** 2;
const LARGE_DOCUMENT_THRESHOLD = 5 * 1024 ** 2;
const FILE_CHUNK_SIZE = DEFAULT_TRANSFER_CHUNK_SIZE;
const TRANSFER_CRYPTO_PIPELINE = 4;
const MAX_ACTIVE_TRANSFERS = 3;
const PROGRESS_UPDATE_INTERVAL_MS = 120;
const STREAM_IMPORT_ORIGIN = "stream-import";
const ROOM_PASSWORD_MARKER = "p2p-share-room-password-v1";
const palette = ["#2563eb", "#0f766e", "#12b981", "#f59f0b", "#e14b3b", "#0891b2"];

function newRoomId() {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return [...bytes].map((value) => alphabet[value % alphabet.length]).join("");
}

function parseHash() {
  const params = new URLSearchParams(location.hash.replace(/^#/, ""));
  const query = new URLSearchParams(location.search);
  if (!params.has("access") && query.has("access")) params.set("access", query.get("access")!);
  if (!params.has("room") && !params.has("invite")) {
    const path = decodeURIComponent(location.pathname).replace(/^\/+|\/+$/g, "");
    if (/^[A-Za-z0-9_-]{3,64}$/.test(path)) params.set("room", path);
  }
  return params;
}

function roomUrl(roomId: string, access?: AccessMode) {
  const url = new URL(`/${encodeURIComponent(roomId)}`, location.origin);
  if (access) url.searchParams.set("access", access);
  return url.toString();
}

// Whimsical display names for the "Use Random" shortcut. Curated to common,
// everyday non-living objects so no generated name is a person or offensive.
const OBJECT_NAMES = [
  "Abacus", "Anchor", "Anvil", "Backpack", "Balloon", "Basket", "Beacon", "Bench",
  "Binoculars", "Blanket", "Bookmark", "Bucket", "Cabinet", "Calendar", "Camera",
  "Candle", "Cart", "Chisel", "Clock", "Colander", "Compass", "Cushion", "Domino",
  "Envelope", "Flask", "Funnel", "Gear", "Gramophone", "Hammer", "Helmet",
  "Hourglass", "Jar", "Kayak", "Kettle", "Kite", "Ladle", "Lantern", "Lighthouse",
  "Locket", "Magnet", "Marble", "Mirror", "Mug", "Notebook", "Paintbrush",
  "Paperclip", "Pendant", "Pendulum", "Pencil", "Periscope", "Projector",
  "Propeller", "Pulley", "Puzzle", "Quilt", "Radio", "Ruler", "Sextant", "Shelf",
  "Skillet", "Stool", "Suitcase", "Sundial", "Teapot", "Telescope",
  "Toolbox", "Trolley", "Umbrella", "Vase", "Wagon", "Whisk", "Winch", "Windmill",
  "Wrench",
];

function randomObjectName() {
  const noun = OBJECT_NAMES[Math.floor(Math.random() * OBJECT_NAMES.length)];
  return `${noun} ${Math.floor(100 + Math.random() * 900)}`;
}

function updateTransfer(
  setter: React.Dispatch<React.SetStateAction<Transfer[]>>,
  id: string,
  changes: Partial<Transfer>,
) {
  setter((current) => current.map((item) => (item.id === id ? { ...item, ...changes } : item)));
}

async function droppedProjectFiles(items: DataTransferItemList): Promise<File[]> {
  const files: File[] = [];
  async function walk(entry: FileSystemEntryLike, prefix = ""): Promise<void> {
    if (entry?.isFile) {
      if (!entry.file) return;
      const file = await new Promise<File>((resolve, reject) => entry.file!(resolve, reject));
      Object.defineProperty(file, "webkitRelativePath", { configurable: true, value: `${prefix}${file.name}` });
      files.push(file);
      return;
    }
    if (entry?.isDirectory) {
      if (!entry.createReader) return;
      const reader = entry.createReader();
      while (true) {
        const batch = await new Promise<FileSystemEntryLike[]>((resolve, reject) => reader.readEntries(resolve, reject));
        if (!batch.length) break;
        for (const child of batch) await walk(child, `${prefix}${entry.name}/`);
      }
    }
  }
  for (const item of Array.from(items)) {
    const entry = (item as DataTransferItem & { webkitGetAsEntry?: () => FileSystemEntryLike | null }).webkitGetAsEntry?.();
    if (entry) await walk(entry);
    else {
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  return files;
}

export function App() {
  const [session, setSession] = useState<Session>();
  const [boot, setBoot] = useState<BootState>();
  const [ready, setReady] = useState(false);
  const [landingOpen, setLandingOpen] = useState(false);
  const [unlockOpen, setUnlockOpen] = useState(false);
  const [unlockPassword, setUnlockPassword] = useState("");
  const [unlockError, setUnlockError] = useState("");
  const [shareOpen, setShareOpen] = useState(false);
  const [inviteLink, setInviteLink] = useState("");
  const [answerToken, setAnswerToken] = useState("");
  const [shareBusy, setShareBusy] = useState(false);
  const [shareError, setShareError] = useState("");
  const [connectionLogsOpen, setConnectionLogsOpen] = useState(false);
  const [connectionRestarting, setConnectionRestarting] = useState(false);
  const [connectionLogs, setConnectionLogs] = useState<ConnectionLog[]>([]);
  const addConnectionLog = useCallback((message: string, level: ConnectionLog["level"] = "info") => {
    setConnectionLogs((current) => [
      ...current,
      { id: crypto.randomUUID(), timestamp: Date.now(), level, message },
    ].slice(-100));
  }, []);
  const [activeWorkspacePanel, setActiveWorkspacePanel] = useState<WorkspacePanel | undefined>(
    () => window.innerWidth > 1100 ? "project" : undefined,
  );
  const setPanelOpen = useCallback((panel: WorkspacePanel, action: SetStateAction<boolean>) => {
    setActiveWorkspacePanel((current) => {
      const isOpen = current === panel;
      const shouldOpen = typeof action === "function" ? action(isOpen) : action;
      if (shouldOpen) return panel;
      return isOpen ? undefined : current;
    });
  }, []);
  const projectOpen = activeWorkspacePanel === "project";
  const filesOpen = activeWorkspacePanel === "files";
  const workbenchOpen = activeWorkspacePanel === "workbench";
  const runnerOpen = activeWorkspacePanel === "runner";
  const activityOpen = activeWorkspacePanel === "activity";
  const reviewOpen = activeWorkspacePanel === "review";
  const chatOpen = activeWorkspacePanel === "chat";
  const publishOpen = activeWorkspacePanel === "publish";
  const setProjectOpen = useCallback((action: SetStateAction<boolean>) => setPanelOpen("project", action), [setPanelOpen]);
  const setFilesOpen = useCallback((action: SetStateAction<boolean>) => setPanelOpen("files", action), [setPanelOpen]);
  const setWorkbenchOpen = useCallback((action: SetStateAction<boolean>) => setPanelOpen("workbench", action), [setPanelOpen]);
  const setRunnerOpen = useCallback((action: SetStateAction<boolean>) => setPanelOpen("runner", action), [setPanelOpen]);
  const setActivityOpen = useCallback((action: SetStateAction<boolean>) => setPanelOpen("activity", action), [setPanelOpen]);
  const setReviewOpen = useCallback((action: SetStateAction<boolean>) => setPanelOpen("review", action), [setPanelOpen]);
  const setChatOpen = useCallback((action: SetStateAction<boolean>) => setPanelOpen("chat", action), [setPanelOpen]);
  const setPublishOpen = useCallback((action: SetStateAction<boolean>) => setPanelOpen("publish", action), [setPanelOpen]);
  const [activeFileId, setActiveFileId] = useState("main");
  const [commandOpen, setCommandOpen] = useState(false);
  const [callOpen, setCallOpen] = useState(false);
  const [securityOpen, setSecurityOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [passwordConfirm, setPasswordConfirm] = useState("");
  const [securityError, setSecurityError] = useState("");
  const [appTheme, setAppTheme] = useState<AppTheme>(() =>
    storedChoice(localStorage.getItem("sharecode:theme"), APP_THEMES, "light"),
  );
  const dark = appTheme === "dark";
  const [accentTheme, setAccentTheme] = useState<AccentTheme>(() =>
    storedAccentChoice(localStorage.getItem("sharecode:accent-theme")),
  );
  const [fontSize, setFontSize] = useState(() =>
    Math.min(20, Math.max(12, Number(localStorage.getItem("sharecode:font-size")) || 14)),
  );
  const [lineWrap, setLineWrap] = useState(
    () => localStorage.getItem("sharecode:line-wrap") === "on",
  );
  const [editorTheme, setEditorTheme] = useState<EditorThemeMode>(
    () => storedChoice(localStorage.getItem("sharecode:editor-theme"), EDITOR_THEMES, "light"),
  );
  const [tabSize, setTabSize] = useState(() => Number(localStorage.getItem("sharecode:tab-size")) || 2);
  const [keyBinding, setKeyBinding] = useState<"standard" | "vim" | "emacs">(
    () => (localStorage.getItem("sharecode:keybinding") as "standard" | "vim" | "emacs") || "standard",
  );
  const [minimap, setMinimap] = useState(() => localStorage.getItem("sharecode:minimap") !== "off");
  const [analysisReport, setAnalysisReport] = useState<AnalysisReport>();
  const [analyzing, setAnalyzing] = useState(false);
  const [projectWarnings, setProjectWarnings] = useState<string[]>([]);
  const [importProgress, setImportProgress] = useState<{
    name: string;
    percent: number;
    bytes: number;
    characters: number;
    lines: number;
    phase: "reading" | "syncing" | "verifying" | "saving";
  }>();
  const storedName = sessionStorage.getItem("sharecode:guest-name") || "";
  const needsOnboarding = useRef(requiresDisplayName(storedName));
  const [onboardingOpen, setOnboardingOpen] = useState(needsOnboarding.current);
  const [onboardingError, setOnboardingError] = useState("");
  const [localName, setLocalName] = useState(storedName);
  // New visitors start with an empty field so they choose their own name;
  // only a previously saved, non-placeholder name is restored into the draft.
  const [nameDraft, setNameDraft] = useState(() => (requiresDisplayName(storedName) ? "" : storedName));
  const [dragActive, setDragActive] = useState(false);
  const [online, setOnline] = useState(navigator.onLine);
  const [installPrompt, setInstallPrompt] = useState<InstallPromptEvent>();
  const [recovery, setRecovery] = useState(true);
  const [revision, setRevision] = useState(0);
  const [stats, setStats] = useState({ lines: 1, words: 0, characters: 0 });
  const [peerCount, setPeerCount] = useState(0);
  const [presences, setPresences] = useState<Presence[]>([]);
  const [peerActivity, setPeerActivity] = useState<PeerActivity[]>([]);
  const knownPresenceRef = useRef(new Map<string, string | undefined>());
  const [followPeerId, setFollowPeerId] = useState<string>();
  const activeFileIdRef = useRef(activeFileId);
  activeFileIdRef.current = activeFileId;
  const localCursorRef = useRef({ anchor: 0, head: 0 });
  const [peerPolicies, setPeerPolicies] = useState<Map<string, AccessMode>>(new Map());
  const peerPoliciesRef = useRef(peerPolicies);
  peerPoliciesRef.current = peerPolicies;
  const [editAccessRequests, setEditAccessRequests] = useState<EditAccessRequest[]>([]);
  const [editAccessRequestPending, setEditAccessRequestPending] = useState(false);
  const [accessOverride, setAccessOverride] = useState<AccessMode>();
  const ownerPeerId = useRef<string | undefined>(undefined);
  const [localFiles, setLocalFiles] = useState<Set<string>>(new Set());
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [transferLimitMbps, setTransferLimitMbps] = useState(() => Number(localStorage.getItem("sharecode:transfer-limit-mbps")) || 0);
  const transfersRef = useRef<Transfer[]>([]);
  transfersRef.current = transfers;
  const pendingDownloadQueue = useRef<Array<{ file: SharedFile; transferId: string; priority: "high" | "normal" | "low" }>>([]);
  const [previewFile, setPreviewFile] = useState<{ file: SharedFile; blob: Blob }>();
  const [toast, setToast] = useState("");
  const [localStream, setLocalStream] = useState<MediaStream>();
  const [remoteStreams, setRemoteStreams] = useState<Map<string, MediaStream>>(new Map());
  const [callMode, setCallMode] = useState<"audio" | "video">();
  const [muted, setMuted] = useState(false);
  const [cameraOff, setCameraOff] = useState(false);
  const [screenSharing, setScreenSharing] = useState(false);
  const [sharingPeerIds, setSharingPeerIds] = useState<Set<string>>(new Set());
  const [callError, setCallError] = useState("");
  const openCall = useCallback(() => {
    setActiveWorkspacePanel(undefined);
    setCallOpen(true);
  }, []);
  const bootStarted = useRef(false);
  const sinks = useRef(new Map<string, IncomingSink>());
  const cancelledTransfers = useRef(new Set<string>());
  const outgoingTransferKeys = useRef(new Map<string, CryptoKey>());
  // File objects are device-backed references. Their bytes are streamed on demand
  // and are not copied into browser memory or IndexedDB when shared.
  const fileSources = useRef(new Map<string, File>());
  const wakeLock = useRef<WakeLockSentinelLike | undefined>(undefined);
  const cameraStream = useRef<MediaStream | undefined>(undefined);
  const screenStream = useRef<MediaStream | undefined>(undefined);
  const callModeRef = useRef<"audio" | "video" | undefined>(undefined);
  const importInput = useRef<HTMLInputElement>(null);
  const importCancelled = useRef(false);
  const importInProgress = useRef(false);
  const localNameRef = useRef(localName);
  const localColor = useMemo(() => palette[Math.floor(Math.random() * palette.length)], []);
  const activeText = session?.codeFiles.get(activeFileId) || session?.text;
  const activeMeta = session?.codeFileMeta.get(activeFileId);
  const storedAccessExpiry = boot?.roomId ? Number(sessionStorage.getItem(`sharecode:access-expiry:${boot.roomId}`)) : NaN;
  const storedAccess = boot?.roomId
    ? (Number.isFinite(storedAccessExpiry) && storedAccessExpiry <= Date.now()
      ? "read"
      : sessionStorage.getItem(`p2p-share:access:${boot.roomId}`) as AccessMode | null)
    : undefined;
  const accessMode: AccessMode = accessOverride || boot?.invite?.access
    || boot?.access
    || storedAccess
    || "edit";
  const isReadOnly = accessMode === "read";
  const accessModeRef = useRef(accessMode);

  useEffect(() => {
    localNameRef.current = localName;
  }, [localName]);

  useEffect(() => {
    accessModeRef.current = accessMode;
  }, [accessMode]);

  useEffect(() => () => {
    screenStream.current?.getTracks().forEach((track) => track.stop());
    cameraStream.current?.getTracks().forEach((track) => track.stop());
  }, []);

  useEffect(() => {
    if (!session || session.codeFiles.has(activeFileId)) return;
    setActiveFileId(session.codeFiles.keys().next().value || "main");
  }, [activeFileId, revision, session]);

  useEffect(() => {
    const handleOnline = () => setOnline(true);
    const handleOffline = () => setOnline(false);
    const handleInstall = (event: Event) => {
      event.preventDefault();
      setInstallPrompt(event as InstallPromptEvent);
    };
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    window.addEventListener("beforeinstallprompt", handleInstall);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("beforeinstallprompt", handleInstall);
    };
  }, []);

  const keepBackgroundActive = Boolean(callMode) || transfers.some((transfer) => transfer.status === "running");
  useEffect(() => {
    if (!keepBackgroundActive || !("wakeLock" in navigator)) return;
    let cancelled = false;
    const acquire = async () => {
      if (document.visibilityState !== "visible" || wakeLock.current) return;
      try {
        const sentinel = await (navigator as Navigator & {
          wakeLock: { request(type: "screen"): Promise<WakeLockSentinelLike> };
        }).wakeLock.request("screen");
        if (cancelled) {
          await sentinel.release();
          return;
        }
        wakeLock.current = sentinel;
        sentinel.addEventListener("release", () => {
          if (wakeLock.current === sentinel) wakeLock.current = undefined;
        });
      } catch {
        // Wake Lock is best effort and may be denied by battery or OS policy.
      }
    };
    const restore = () => {
      if (document.visibilityState === "visible") void acquire();
    };
    void acquire();
    document.addEventListener("visibilitychange", restore);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", restore);
      const current = wakeLock.current;
      wakeLock.current = undefined;
      void current?.release();
    };
  }, [keepBackgroundActive]);

  const showToast = useCallback((message: string) => {
    setToast(message);
    window.setTimeout(() => setToast(""), 3200);
  }, []);

  const restartConnection = useCallback(async () => {
    if (!session || connectionRestarting) return;
    setConnectionRestarting(true);
    setShareError("");
    addConnectionLog("Restart requested. Stopping the current peer routes…");
    try {
      await session.signaling.reconnect();
      addConnectionLog("Connection restarted. Re-discovered browsers in this room.", "success");
      showToast("Connection restarted");
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not restart the connection.";
      addConnectionLog(message, "error");
      setShareError(message);
    } finally {
      setConnectionRestarting(false);
    }
  }, [addConnectionLog, connectionRestarting, session, showToast]);

  const copyConnectionDiagnostics = useCallback(async () => {
    if (!session) return;
    const report = {
      roomId: session.roomId,
      online,
      peerRoutes: peerCount,
      browser: navigator.userAgent,
      timestamp: new Date().toISOString(),
      logs: connectionLogs.map(({ timestamp, level, message }) => ({ timestamp, level, message })),
    };
    try {
      await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
      showToast("Connection diagnostics copied");
    } catch {
      showToast("Could not copy connection diagnostics");
    }
  }, [connectionLogs, online, peerCount, session, showToast]);

  const startSession = useCallback(
    async (bootState: BootState, key?: CryptoKey) => {
      const doc = new Y.Doc();
      if (bootState.record?.payload) {
        const update = await decryptBytes(
          { payload: bootState.record.payload, iv: bootState.record.iv },
          key,
        );
        Y.applyUpdate(doc, update, "restore");
      }
      const text = doc.getText("content");
      const meta = doc.getMap("meta");
      const files = doc.getMap<SharedFile>("files");
      const messages = doc.getArray<ChatMessage>("chat");
      const logs = doc.getArray<VersionLog>("versions");
      const runner = doc.getMap("runner");
      const codeFiles = doc.getMap<Y.Text>("code-files");
      const codeFileMeta = doc.getMap<CodeFileMeta>("code-file-meta");
      const reviews = doc.getArray<ReviewEntry>("reviews");
      const description = doc.getText("description");
      if (!meta.has("name")) meta.set("name", bootState.record?.name || "untitled");
      if (!meta.has("language")) meta.set("language", bootState.record?.language || "text");
      if (bootState.owner && !meta.has("creatorName")) meta.set("creatorName", localNameRef.current);
      if (!meta.has("visibility")) meta.set("visibility", "private");
      if (!meta.has("projectManifest")) {
        meta.set("projectManifest", {
          version: 1,
          name: String(bootState.record?.name || "untitled-project"),
          description: "",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        } satisfies ProjectManifest);
      }
      const grantedAccess = bootState.invite?.access || bootState.access;
      if (grantedAccess) {
        sessionStorage.setItem(`p2p-share:access:${bootState.roomId}`, grantedAccess);
      }
      if (!codeFiles.has("main")) {
        const main = new Y.Text();
        if (text.length) main.insert(0, text.toString());
        codeFiles.set("main", main);
        codeFileMeta.set("main", {
          name: String(meta.get("name") || "untitled"),
          language: String(meta.get("language") || "text"),
          createdBy: localNameRef.current,
          createdAt: Date.now(),
        });
      }
      const mainText = codeFiles.get("main")!;
      const locked = Boolean(bootState.record?.locked || bootState.invite?.locked || bootState.firebaseSecurity?.locked);
      const salt = bootState.record?.salt || bootState.invite?.salt || bootState.firebaseSecurity?.salt;
      const mesh = new PeerMesh(bootState.roomId, key, await loadIceServers());
      const signaling = new FirebaseSignaling(
        bootState.roomId,
        mesh,
        () => localNameRef.current,
        {
          locked,
          salt,
          verificationPayload: bootState.firebaseSecurity?.verificationPayload,
          verificationIv: bootState.firebaseSecurity?.verificationIv,
        },
      );
      const tabs = new CrossTabCoordinator(bootState.roomId);
      const availableIds: string[] = [];
      for (const [id, file] of files.entries()) {
        if (await getFile(bootState.roomId, id)) {
          availableIds.push(id);
          // Peer IDs are intentionally ephemeral, so recovered file ownership follows this tab.
          files.set(id, { ...file, owner: mesh.peerId, ownerName: localNameRef.current, providers: [mesh.peerId] });
        }
      }
      setLocalFiles(new Set(availableIds));
      setSession({
        roomId: bootState.roomId, doc, text: mainText, meta, files, messages, logs, runner,
        codeFiles, codeFileMeta, reviews, description, mesh, key, locked, salt, tabs, signaling,
        owner: Boolean(bootState.owner),
      });
      setConnectionLogs([{
        id: crypto.randomUUID(),
        timestamp: Date.now(),
        level: "info",
        message: "Starting automatic connection and browser discovery…",
      }]);
      void signaling.connect().catch((error) => {
        addConnectionLog(
          `Automatic connection failed. ${error instanceof Error ? error.message : "Manual invites are still available."}`,
          "error",
        );
        mesh.reportError(
          `Automatic connection is unavailable. Manual invites still work. ${
            error instanceof Error ? error.message : ""
          }`.trim(),
        );
      });
      const recoverySetting = localStorage.getItem(`sharecode:recovery:${bootState.roomId}`) !== "off";
      setRecovery(recoverySetting);
      history.replaceState(null, "", roomUrl(bootState.roomId));
      setReady(true);
      if (bootState.inviteToken && !needsOnboarding.current) setShareOpen(true);
    },
    [addConnectionLog],
  );

  useEffect(() => {
    if (bootStarted.current) return;
    bootStarted.current = true;
    void (async () => {
      try {
        const params = parseHash();
        const inviteToken = params.get("invite") || undefined;
        if (!inviteToken && !params.get("room")) {
          setLandingOpen(true);
          setReady(true);
          return;
        }
        const invite = inviteToken ? await inspectInvite(inviteToken) : undefined;
        const roomId = invite?.roomId || params.get("room") || newRoomId();
        const record = await getRoom(roomId);
        let firebaseSecurity: FirebaseRoomSecurity | undefined;
        const explicitNewRoom = sessionStorage.getItem(`p2p-share:created-room:${roomId}`) === "yes";
        if (!explicitNewRoom && import.meta.env.VITE_UI_SMOKE_LOCAL_ONLY !== "true") {
          try {
            firebaseSecurity = await getFirebaseRoomSecurity(roomId);
          } catch {
            // The existing manual invite path remains available when Firebase is unreachable.
          }
        }
        const requestedAccess = params.get("access");
        if (!requestedAccess && !invite?.access) {
          // A plain room URL is an editable entry point. Temporary read-only
          // state must come from an explicit access URL/invite or a live owner
          // access-change message, not from stale session storage.
          sessionStorage.removeItem(`p2p-share:access:${roomId}`);
          sessionStorage.removeItem(`sharecode:access-expiry:${roomId}`);
        }
        const access = requestedAccess === "read" ? "read" as const : requestedAccess === "edit" ? "edit" as const : undefined;
        const owner = firebaseSecurity?.isOwner === true
          || sessionStorage.getItem(`p2p-share:created-room:${roomId}`) === "yes";
        let state: BootState = { roomId, record, invite, inviteToken, access, firebaseSecurity, owner };
        const createPassword = sessionStorage.getItem(`p2p-share:create-password:${roomId}`);
        if (createPassword && owner && !record && !firebaseSecurity) {
          sessionStorage.removeItem(`p2p-share:create-password:${roomId}`);
          const salt = createSalt();
          const key = await deriveRoomKey(createPassword, salt);
          const verification = await encryptBytes(new TextEncoder().encode(ROOM_PASSWORD_MARKER), key);
          state = {
            ...state,
            firebaseSecurity: {
              locked: true,
              salt,
              verificationPayload: verification.payload,
              verificationIv: verification.iv,
              isOwner: true,
            },
          };
          setBoot(state);
          await startSession(state, key);
          return;
        }
        sessionStorage.removeItem(`p2p-share:create-password:${roomId}`);
        setBoot(state);
        if (record?.locked || invite?.locked || firebaseSecurity?.locked) {
          const pendingPassword = sessionStorage.getItem(`p2p-share:pending-password:${roomId}`);
          if (pendingPassword) {
            sessionStorage.removeItem(`p2p-share:pending-password:${roomId}`);
            try {
              const salt = record?.salt || invite?.salt || firebaseSecurity?.salt;
              if (!salt) throw new Error("This protected room is missing its encryption salt.");
              const key = await deriveRoomKey(pendingPassword, salt);
              if (firebaseSecurity?.verificationPayload) {
                const marker = await decryptBytes({
                  payload: firebaseSecurity.verificationPayload,
                  iv: firebaseSecurity.verificationIv,
                }, key);
                if (new TextDecoder().decode(marker) !== ROOM_PASSWORD_MARKER) throw new Error("Incorrect room password.");
              }
              await startSession(state, key);
            } catch {
              setUnlockPassword(pendingPassword);
              setUnlockError("Incorrect room password.");
              setUnlockOpen(true);
            }
          } else {
            setUnlockOpen(true);
          }
        } else {
          await startSession(state);
        }
      } catch (error) {
        setUnlockError(error instanceof Error ? error.message : "Could not open this room.");
        setUnlockOpen(true);
      }
    })();
  }, [startSession]);

  const sessionTabs = session?.tabs;
  const sessionSignaling = session?.signaling;
  useEffect(() => {
    if (!sessionTabs || !sessionSignaling) return;
    return () => {
      sessionTabs.close();
      sessionSignaling.disconnect();
    };
  }, [sessionSignaling, sessionTabs]);

  useEffect(() => {
    if (!session || !("serviceWorker" in navigator)) return;
    let registration: ServiceWorkerRegistration | undefined;
    const updateFound = () => {
      const worker = registration?.installing;
      worker?.addEventListener("statechange", () => {
        if (worker.state === "installed" && navigator.serviceWorker.controller) {
          session.tabs.announceAppUpdate("update");
          showToast("A new app version is ready. Reload when convenient.");
        }
      });
    };
    void navigator.serviceWorker.ready.then((value) => {
      registration = value;
      registration.addEventListener("updatefound", updateFound);
    });
    return () => registration?.removeEventListener("updatefound", updateFound);
  }, [session, showToast]);

  useEffect(() => {
    if (!session || importInProgress.current) return;
    const timer = window.setTimeout(
      () => setStats(documentStats(activeText?.toString() || "")),
      (activeText?.length || 0) > LARGE_DOCUMENT_THRESHOLD ? 900 : 250,
    );
    return () => window.clearTimeout(timer);
  }, [activeText, revision, session]);

  useEffect(() => {
    if (!session || isReadOnly || !activeText || !activeMeta || activeMeta.language !== "text" || activeText.length < 8 || activeText.length > 1_000_000) return;
    const timer = window.setTimeout(() => {
      const detected = detectLanguage(activeText.toString(), activeMeta.name);
      if (detected !== "text") session.codeFileMeta.set(activeFileId, { ...activeMeta, language: detected });
    }, 550);
    return () => window.clearTimeout(timer);
  }, [activeFileId, activeMeta, activeText, isReadOnly, revision, session]);

  useEffect(() => {
    if (!session) return;
    const cleanupTransferStorage = (transferId: string) =>
      deleteTransferChunks(session.roomId, transferId).catch(() => undefined);
    void getTransferStates(session.roomId).then((states) => {
      states.forEach((state) => {
        const file = session.files.get(state.fileId);
        if (!file || file.size !== state.size || sinks.current.has(state.transferId)) return;
        const sink: IncomingSink = {
          file,
          transferId: state.transferId,
          chain: Promise.resolve(),
          chunkDigests: [...state.chunkDigests],
          expectedIndex: state.expectedIndex,
          receivedBytes: state.receivedBytes,
          expectedChunks: state.totalChunks,
          chunkSize: state.chunkSize,
          fileHandle: state.fileHandle,
          lastProgressAt: 0,
          startedAt: state.updatedAt,
        };
        sinks.current.set(state.transferId, sink);
        setTransfers((current) => current.some((transfer) => transfer.id === state.transferId)
          ? current
          : [...current, {
              id: state.transferId,
              fileId: state.fileId,
              name: state.name,
              direction: "receive",
              transferred: state.receivedBytes,
              total: state.size,
              status: "failed",
              error: "Interrupted transfer can resume from the last verified chunk.",
              startedAt: state.updatedAt,
              phase: "transferring",
              peerId: state.provider,
            }]);
      });
    }).catch(() => undefined);
    const presencePayload = () => ({
        type: "presence",
        peerId: session.mesh.peerId,
        name: localNameRef.current,
        color: localColor,
        access: accessModeRef.current,
        owner: session.owner,
        fileId: activeFileIdRef.current,
        cursor: { fileId: activeFileIdRef.current, ...localCursorRef.current },
        seenAt: Date.now(),
      });
    const sendPresence = () => void session.mesh.sendToConnected(presencePayload());
    const offPeers = session.mesh.on("peers", (event) => {
      setPeerCount(event.detail);
      addConnectionLog(
        event.detail > 0
          ? `${event.detail} peer ${event.detail === 1 ? "route is" : "routes are"} connected.`
          : "No peer routes are connected; discovery is still running.",
        event.detail > 0 ? "success" : "info",
      );
      if (event.detail > 0) {
        void Promise.all(session.mesh.connectedPeerIds.map((peerId) =>
          session.mesh.sendTo(peerId, {
            type: "sync-request",
            vector: bytesToBase64(Y.encodeStateVector(session.doc)),
          }),
        ));
        sendPresence();
      }
    });
    const offError = session.mesh.on("error", (event) => {
      setShareError(event.detail);
      addConnectionLog(event.detail, "error");
    });
    const offMessage = session.mesh.on("message", (event) => {
      const { origin, body } = event.detail;
      void (async () => {
        if (body.type === "y-update" || body.type === "sync-response") {
          Y.applyUpdate(session.doc, base64ToBytes(String(body.update)), "remote");
          return;
        }
        if (body.type === "sync-request") {
          if (!session.mesh.isPeerConnected(origin)) return;
          const vector = base64ToBytes(String(body.vector));
          await session.mesh.sendTo(origin, {
            type: "sync-response",
            update: bytesToBase64(Y.encodeStateAsUpdate(session.doc, vector)),
          });
          return;
        }
        if (body.type === "hello") {
          if (!session.mesh.isPeerConnected(origin)) return;
          await session.mesh.sendTo(origin, presencePayload());
          await session.mesh.sendTo(origin, {
            type: "sync-request",
            vector: bytesToBase64(Y.encodeStateVector(session.doc)),
          });
          return;
        }
        if (body.type === "presence") {
          const next: Presence = {
            peerId: String(body.peerId),
            name: String(body.name),
            color: String(body.color),
            lastSeen: Number(body.seenAt),
            access: body.access === "read" ? "read" : "edit",
            owner: body.owner === true,
            quality: session.mesh.getPeerQuality(origin),
            fileId: typeof body.fileId === "string" ? body.fileId : undefined,
            cursor: body.cursor && typeof body.cursor === "object"
              ? {
                  fileId: String((body.cursor as { fileId?: unknown }).fileId || ""),
                  anchor: Number((body.cursor as { anchor?: unknown }).anchor) || 0,
                  head: Number((body.cursor as { head?: unknown }).head) || 0,
                }
              : undefined,
          };
          const wasKnown = knownPresenceRef.current.has(next.peerId);
          const previousFileId = knownPresenceRef.current.get(next.peerId);
          if (!wasKnown) {
            const activity: PeerActivity = { id: crypto.randomUUID(), peerId: next.peerId, name: next.name, action: "joined", at: Date.now() };
            setPeerActivity((current) => [activity, ...current].slice(0, 50));
          } else if (next.fileId && previousFileId !== next.fileId) {
            const activity: PeerActivity = {
              id: crypto.randomUUID(),
              peerId: next.peerId,
              name: next.name,
              action: "active-file",
              fileName: session.codeFileMeta.get(next.fileId)?.name,
              at: Date.now(),
            };
            setPeerActivity((current) => [activity, ...current].slice(0, 50));
          }
          knownPresenceRef.current.set(next.peerId, next.fileId);
          setPresences((current) => [
            ...current.filter((item) => item.peerId !== next.peerId),
            next,
          ]);
          const announcedAccess = body.access === "read" ? "read" : "edit";
          setPeerPolicies((current) => new Map(current).set(next.peerId, announcedAccess));
          if (body.owner === true) ownerPeerId.current = next.peerId;
          return;
        }
        if (body.type === "access-change" && body.target === session.mesh.peerId) {
          if (session.owner) return;
          const senderAccess = peerPoliciesRef.current.get(origin);
          if (origin !== ownerPeerId.current && senderAccess !== "edit") return;
          const nextAccess: AccessMode = body.access === "read" ? "read" : "edit";
          setAccessOverride(nextAccess);
          setEditAccessRequestPending(false);
          sessionStorage.setItem(`p2p-share:access:${session.roomId}`, nextAccess);
          const expiresAt = Number(body.expiresAt);
          if (Number.isFinite(expiresAt) && expiresAt > Date.now()) {
            sessionStorage.setItem(`sharecode:access-expiry:${session.roomId}`, String(expiresAt));
            window.setTimeout(() => {
              if (Date.now() < expiresAt) return;
              setAccessOverride("read");
              sessionStorage.setItem(`p2p-share:access:${session.roomId}`, "read");
              sessionStorage.removeItem(`sharecode:access-expiry:${session.roomId}`);
              showToast("Your temporary edit permission expired.");
            }, expiresAt - Date.now());
          }
          showToast(nextAccess === "read" ? "The room owner changed your access to read only." : "The room owner granted edit access.");
          return;
        }
        if (body.type === "access-request" && session.mesh.isPeerConnected(origin)) {
          if (accessModeRef.current === "read") return;
          setEditAccessRequests((current) => current.some((request) => request.requestId === String(body.requestId))
            ? current
            : [...current, {
                requestId: String(body.requestId),
                peerId: origin,
                name: String(body.name || "Peer"),
                createdAt: Date.now(),
              }].slice(-20));
          showToast(`${String(body.name || "A peer")} requested edit access`);
          return;
        }
        if (body.type === "access-request-result" && body.target === session.mesh.peerId) {
          setEditAccessRequestPending(false);
          showToast(body.approved === true ? "Edit access granted" : "Edit access request declined");
          return;
        }
        if (body.type === "peer-offer" && body.target === session.mesh.peerId) {
          await session.mesh.acceptPeerOffer(
            String(body.offerId),
            String(body.inviter),
            body.description as RTCSessionDescriptionInit,
          );
          return;
        }
        if (body.type === "peer-answer" && body.target === session.mesh.peerId) {
          await session.mesh.acceptPeerAnswer(
            String(body.offerId),
            String(body.responder),
            body.description as RTCSessionDescriptionInit,
          );
          return;
        }
        if (body.type === "call-state") {
          const peerId = String(body.peerId);
          if (body.active) {
            openCall();
            if (body.sharing === true) {
              setSharingPeerIds((current) => new Set(current).add(peerId));
              showToast(`${String(body.name)} is sharing their screen`);
            } else if (body.sharing === false) {
              setSharingPeerIds((current) => {
                const next = new Set(current);
                next.delete(peerId);
                return next;
              });
            } else {
              showToast(`${String(body.name)} started a ${String(body.mode)} call`);
            }
          } else {
            setRemoteStreams((current) => {
              const next = new Map(current);
              next.delete(peerId);
              return next;
            });
            setSharingPeerIds((current) => {
              const next = new Set(current);
              next.delete(peerId);
              return next;
            });
          }
          return;
        }
        if (body.type === "file-request" && body.target === session.mesh.peerId) {
          await sendFile(
            session,
            String(body.fileId),
            String(body.transferId),
            origin,
            setTransfers,
            fileSources.current.get(String(body.fileId)),
            () => cancelledTransfers.current.has(String(body.transferId)),
            outgoingTransferKeys.current,
            Number(body.resumeFrom) || 0,
            Number(body.resumeChunkSize) || undefined,
            transferLimitMbps,
          );
          return;
        }
        if (body.type === "file-start" && body.target === session.mesh.peerId) {
          const transferId = String(body.transferId);
          const sink = sinks.current.get(transferId);
          if (!sink) return;
          const chunkSize = Number(body.chunkSize);
          const totalChunks = Number(body.totalChunks);
          const expectedChunks = expectedTransferChunks(sink.file.size, chunkSize);
          if (
            chunkSize < 1024
            || chunkSize > MAX_TRANSFER_CHUNK_SIZE
            || expectedChunks === undefined
            || totalChunks !== expectedChunks
          ) {
            const message = "The sender supplied invalid file transfer metadata.";
            updateTransfer(setTransfers, transferId, { status: "failed", error: message });
            sinks.current.delete(transferId);
            if (sink.writable?.abort) await sink.writable.abort().catch(() => undefined);
            await session.mesh.sendTo(origin, { type: "file-error", target: origin, transferId, message }).catch(() => undefined);
            return;
          }
          sink.key = await importTransferKey(String(body.key));
          sink.expectedChunks = totalChunks;
          sink.chunkSize = chunkSize;
          if (!sink.writable) {
            await putTransferState({
              roomId: session.roomId,
              transferId,
              fileId: sink.file.id,
              name: sink.file.name,
              type: sink.file.type,
              size: sink.file.size,
              provider: origin,
              chunkSize,
              totalChunks,
              expectedIndex: sink.expectedIndex,
              receivedBytes: sink.receivedBytes,
              chunkDigests: sink.chunkDigests,
              updatedAt: Date.now(),
              fileHandle: sink.fileHandle as FileSystemFileHandle | undefined,
            });
          }
          updateTransfer(setTransfers, transferId, { phase: "transferring" });
          return;
        }
        if (body.type === "file-chunk-v2" && body.target === session.mesh.peerId) {
          const transferId = String(body.transferId);
          const sink = sinks.current.get(transferId);
          if (!sink) return;
          const rawData = body.data;
          const encrypted = rawData instanceof Uint8Array
            ? rawData
            : rawData instanceof ArrayBuffer
            ? new Uint8Array(rawData)
            : null;
          if (!encrypted) throw new Error("Received an invalid binary file chunk.");
          const index = Number(body.index);
          const chunkHash = String(body.hash);
          sink.chain = sink.chain.then(async () => {
            if (!sink.key) throw new Error("The encrypted transfer key was not received.");
            if (index !== sink.expectedIndex) {
              throw new Error(`File chunk sequence mismatch: expected ${sink.expectedIndex + 1}, received ${index + 1}.`);
            }
            const bytes = await decryptTransferChunk(
              encrypted,
              String(body.iv),
              sink.key,
              transferId,
              index,
            );
            if (await chunkDigest(bytes) !== chunkHash) {
              throw new Error(`File chunk ${index + 1} failed its SHA-256 integrity check.`);
            }
            if (sink.receivedBytes + bytes.length > sink.file.size) {
              throw new Error("The incoming file exceeded its advertised size.");
            }
            if (sink.writable) {
              await sink.writable.write(bytes);
            } else {
              if (!sink.bufferedChunks) sink.bufferedChunks = [];
              sink.bufferedChunks.push(bytes);
            }
            sink.chunkDigests.push(chunkHash);
            sink.expectedIndex += 1;
            sink.receivedBytes += bytes.length;
            if (!sink.writable && (sink.expectedIndex % 4 === 0 || sink.expectedIndex === sink.expectedChunks)) {
              await putTransferState({
                roomId: session.roomId,
                transferId,
                fileId: sink.file.id,
                name: sink.file.name,
                type: sink.file.type,
                size: sink.file.size,
                provider: origin,
                chunkSize: sink.chunkSize || Math.ceil(sink.file.size / (sink.expectedChunks || 1)),
                totalChunks: sink.expectedChunks || 0,
                expectedIndex: sink.expectedIndex,
                receivedBytes: sink.receivedBytes,
                chunkDigests: sink.chunkDigests,
                updatedAt: Date.now(),
                fileHandle: sink.fileHandle as FileSystemFileHandle | undefined,
              });
            }
            const now = Date.now();
            if (
              now - sink.lastProgressAt >= PROGRESS_UPDATE_INTERVAL_MS
              || sink.receivedBytes === sink.file.size
            ) {
              const elapsed = Math.max(0.25, (now - sink.startedAt) / 1000);
              updateTransfer(setTransfers, transferId, {
                transferred: sink.receivedBytes,
                bytesPerSecond: sink.receivedBytes / elapsed,
                phase: "transferring",
              });
              sink.lastProgressAt = now;
            }
          }).catch(async (error) => {
            const message = error instanceof Error ? error.message : "Encrypted file transfer failed.";
            updateTransfer(setTransfers, transferId, { status: "failed", error: message });
            if (sink.writable || cancelledTransfers.current.has(transferId)) {
              sinks.current.delete(transferId);
              await cleanupTransferStorage(transferId);
              if (sink.writable?.abort) await sink.writable.abort().catch(() => undefined);
            }
            await session.mesh.sendTo(origin, { type: "file-error", target: origin, transferId, message }).catch(() => undefined);
          });
          return;
        }
        if (body.type === "file-end-v2" && body.target === session.mesh.peerId) {
          const transferId = String(body.transferId);
          const sink = sinks.current.get(transferId);
          if (!sink) return;
          sink.chain = sink.chain.then(async () => {
            updateTransfer(setTransfers, transferId, { phase: "verifying" });
            if (sink.receivedBytes !== sink.file.size) {
              throw new Error(`File size mismatch: received ${sink.receivedBytes} of ${sink.file.size} bytes.`);
            }
            if (sink.expectedChunks !== undefined && sink.expectedIndex !== sink.expectedChunks) {
              throw new Error(`File is incomplete: received ${sink.expectedIndex} of ${sink.expectedChunks} chunks.`);
            }
            if (await transferDigest(sink.chunkDigests) !== String(body.digest)) {
              throw new Error("The completed file failed its SHA-256 transfer integrity check.");
            }
            if (sink.writable) {
              await sink.writable.close();
            } else {
              let finishedBlob: Blob;
              if (sink.bufferedChunks && sink.bufferedChunks.length > 0) {
                // Blob accepts typed-array parts directly. Avoid copying every
                // decrypted chunk again just to turn it into an ArrayBuffer.
                finishedBlob = new Blob(sink.bufferedChunks, { type: sink.file.type });
                void putFile(session.roomId, sink.file.id, finishedBlob).catch(() => undefined);
              } else {
                finishedBlob = await finishChunks(session.roomId, transferId, sink.file.id, sink.file.type);
              }
              fileSources.current.set(sink.file.id, new File([finishedBlob], sink.file.name, { type: sink.file.type }));
              setLocalFiles((current) => new Set(current).add(sink.file.id));
              const currentMeta = session.files.get(sink.file.id);
              if (currentMeta) {
                session.files.set(sink.file.id, {
                  ...currentMeta,
                  providers: [...new Set([...(currentMeta.providers || [currentMeta.owner]), session.mesh.peerId])],
                });
              }
            }
            updateTransfer(setTransfers, transferId, {
              status: "done",
              transferred: sink.file.size,
              phase: "verifying",
            });
            await deleteTransferState(session.roomId, transferId);
            sinks.current.delete(transferId);
            await session.mesh.sendTo(origin, {
              type: "file-received",
              target: origin,
              transferId,
              digest: body.digest,
            });
            showToast(`${sink.file.name} received and verified`);
          }).catch(async (error) => {
            const message = error instanceof Error ? error.message : "File verification failed.";
            updateTransfer(setTransfers, transferId, { status: "failed", error: message });
            if (sink.writable || cancelledTransfers.current.has(transferId)) {
              sinks.current.delete(transferId);
              await cleanupTransferStorage(transferId);
              if (sink.writable?.abort) await sink.writable.abort().catch(() => undefined);
            }
            await session.mesh.sendTo(origin, { type: "file-error", target: origin, transferId, message }).catch(() => undefined);
          });
          return;
        }
        if (body.type === "file-received" && body.target === session.mesh.peerId) {
          const transferId = String(body.transferId);
          outgoingTransferKeys.current.delete(transferId);
          updateTransfer(setTransfers, transferId, {
            status: "done",
            phase: "verifying",
          });
          return;
        }
        if (body.type === "file-chunk" && body.target === session.mesh.peerId) {
          const transferId = String(body.transferId);
          const sink = sinks.current.get(transferId);
          if (!sink) return;
          const bytes = base64ToBytes(String(body.data));
          const index = Number(body.index);
          sink.chain = sink.chain.then(async () => {
            if (sink.writable) await sink.writable.write(bytes);
            else await putChunk(session.roomId, transferId, index, bytes);
            updateTransfer(setTransfers, transferId, { transferred: Number(body.offset) + bytes.length });
          }).catch(async (error) => {
            const message = error instanceof Error ? error.message : "File transfer storage failed.";
            updateTransfer(setTransfers, transferId, { status: "failed", error: message });
            sinks.current.delete(transferId);
            await cleanupTransferStorage(transferId);
            if (sink.writable?.abort) await sink.writable.abort().catch(() => undefined);
            await session.mesh.sendTo(origin, { type: "file-error", target: origin, transferId, message }).catch(() => undefined);
          });
          return;
        }
        if (body.type === "file-end" && body.target === session.mesh.peerId) {
          const transferId = String(body.transferId);
          const sink = sinks.current.get(transferId);
          if (!sink) return;
          sink.chain = sink.chain.then(async () => {
            if (sink.writable) {
              await sink.writable.close();
            } else {
              await finishChunks(
                session.roomId,
                transferId,
                sink.file.id,
                sink.file.type,
              );
              setLocalFiles((current) => new Set(current).add(sink.file.id));
              const currentMeta = session.files.get(sink.file.id);
              if (currentMeta) {
                session.files.set(sink.file.id, {
                  ...currentMeta,
                  providers: [...new Set([...(currentMeta.providers || [currentMeta.owner]), session.mesh.peerId])],
                });
              }
            }
            updateTransfer(setTransfers, transferId, {
              status: "done",
              transferred: sink.file.size,
            });
            await deleteTransferState(session.roomId, transferId);
            sinks.current.delete(transferId);
            showToast(`${sink.file.name} received`);
          });
          return;
        }
        if (body.type === "file-error" && body.target === session.mesh.peerId) {
          const transferId = String(body.transferId);
          const sink = sinks.current.get(transferId);
          if (sink?.writable?.abort) await sink.writable.abort().catch(() => undefined);
          updateTransfer(setTransfers, transferId, {
            status: "failed",
            error: String(body.message),
          });
          if (sink?.writable || cancelledTransfers.current.has(transferId)) {
            sinks.current.delete(transferId);
            await cleanupTransferStorage(transferId);
            await deleteTransferState(session.roomId, transferId);
          }
          showToast(String(body.message));
        }
        if (body.type === "file-cancel" && body.target === session.mesh.peerId) {
          const transferId = String(body.transferId);
          cancelledTransfers.current.add(transferId);
          outgoingTransferKeys.current.delete(transferId);
          const sink = sinks.current.get(transferId);
          if (sink?.writable?.abort) await sink.writable.abort().catch(() => undefined);
          sinks.current.delete(transferId);
          await cleanupTransferStorage(transferId);
          await deleteTransferState(session.roomId, transferId);
          updateTransfer(setTransfers, transferId, { status: "failed", error: "Transfer cancelled by the other peer." });
          showToast("Transfer cancelled by the other peer");
        }
      })().catch((error) => {
        const message = error instanceof Error ? error.message : "Peer operation failed.";
        showToast(message);
      });
    });
    const offMedia = session.mesh.on("media", (event) => {
      setRemoteStreams((current) => new Map(current).set(event.detail.peerId, event.detail.stream));
    });
    const offReconnect = session.mesh.on("reconnect", (event) => {
      session.signaling.repairPeer(event.detail.peerId);
      showToast("Repairing a peer route…");
    });
    const heartbeat = window.setInterval(() => {
      sendPresence();
      setPresences((current) => current.filter((item) => Date.now() - item.lastSeen < 45_000));
    }, 15_000);
    return () => {
      offPeers();
      offError();
      offMessage();
      offMedia();
      offReconnect();
      window.clearInterval(heartbeat);
      for (const [transferId, sink] of sinks.current) {
        if (sink.writable || cancelledTransfers.current.has(transferId)) void cleanupTransferStorage(transferId);
      }
      sinks.current.clear();
      session.mesh.disconnect();
    };
  }, [addConnectionLog, localColor, openCall, session, showToast, transferLimitMbps]);

  useEffect(() => {
    if (!session) return;
    const refreshCredentials = () => {
      void loadIceServers(true)
        .then((iceServers) => session.mesh.updateIceServers(iceServers))
        .catch(() => undefined);
    };
    const timer = window.setInterval(refreshCredentials, 35 * 60 * 1000);
    const refreshAfterBackground = () => {
      if (document.visibilityState === "visible") {
        void loadIceServers()
          .then((iceServers) => session.mesh.updateIceServers(iceServers))
          .catch(() => undefined);
      }
    };
    document.addEventListener("visibilitychange", refreshAfterBackground);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshAfterBackground);
    };
  }, [session]);

  const unlock = async () => {
    if (!boot) return;
    if (!unlockPassword) {
      setUnlockError("Enter the room password.");
      return;
    }
    setUnlockError("");
    try {
      const salt = boot.record?.salt || boot.invite?.salt || boot.firebaseSecurity?.salt;
      if (!salt) throw new Error("This locked room is missing its encryption salt.");
      const key = await deriveRoomKey(unlockPassword, salt);
      if (boot.firebaseSecurity?.verificationPayload) {
        try {
          const marker = await decryptBytes({
            payload: boot.firebaseSecurity.verificationPayload,
            iv: boot.firebaseSecurity.verificationIv,
          }, key);
          if (new TextDecoder().decode(marker) !== ROOM_PASSWORD_MARKER) {
            throw new Error("Incorrect room password.");
          }
        } catch {
          throw new Error("Incorrect room password.");
        }
      }
      await startSession(boot, key);
      setUnlockOpen(false);
      setUnlockPassword("");
    } catch (error) {
      setUnlockError(error instanceof Error ? error.message : "Could not unlock this room.");
    }
  };

  const createInvite = async (access: AccessMode, invitePassword?: string) => {
    if (!session) return;
    setShareBusy(true);
    setShareError("");
    try {
      if (invitePassword && !session.locked) {
        const salt = createSalt();
        const key = await deriveRoomKey(invitePassword, salt);
        const verification = await encryptBytes(new TextEncoder().encode(ROOM_PASSWORD_MARKER), key);
        await session.signaling.setRoomSecurity(true, salt, verification);
        session.mesh.setKey(key);
        const protectedSession = { ...session, key, locked: true, salt };
        setSession(protectedSession);
        await persist(protectedSession);
        await session.signaling.reconnect();
      }
      setInviteLink(roomUrl(session.roomId, access));
    } catch (error) {
      setShareError(error instanceof Error ? error.message : "Could not create an invite.");
    } finally {
      setShareBusy(false);
    }
  };

  const joinInvite = async () => {
    if (!session || !boot?.inviteToken) return;
    setShareBusy(true);
    setShareError("");
    try {
      setAnswerToken(await session.mesh.acceptInvite(boot.inviteToken));
    } catch (error) {
      setShareError(error instanceof Error ? error.message : "Could not create an answer.");
    } finally {
      setShareBusy(false);
    }
  };

  const applyPassword = async () => {
    if (!session) return;
    setSecurityError("");
    if (password.length < 8) {
      setSecurityError("Use at least 8 characters.");
      return;
    }
    if (password !== passwordConfirm) {
      setSecurityError("Passwords do not match.");
      return;
    }
    const salt = createSalt();
    const key = await deriveRoomKey(password, salt);
    const verification = await encryptBytes(new TextEncoder().encode(ROOM_PASSWORD_MARKER), key);
    try {
      await session.signaling.setRoomSecurity(true, salt, verification);
    } catch (error) {
      setSecurityError(error instanceof Error ? error.message : "Only the room creator can protect this room.");
      return;
    }
    session.mesh.setKey(key);
    void session.signaling.reconnect();
    const next = { ...session, key, locked: true, salt };
    setSession(next);
    setPassword("");
    setPasswordConfirm("");
    setSecurityOpen(false);
    await persist(next);
    showToast("Room locked. Existing peers were disconnected.");
  };

  const removePassword = async () => {
    if (!session) return;
    try {
      await session.signaling.setRoomSecurity(false);
    } catch (error) {
      setSecurityError(error instanceof Error ? error.message : "Only the room creator can remove room protection.");
      return;
    }
    session.mesh.setKey(undefined);
    void session.signaling.reconnect();
    const next = { ...session, key: undefined, locked: false, salt: undefined };
    setSession(next);
    setSecurityOpen(false);
    await persist(next);
    showToast("Password removed. Existing peers were disconnected.");
  };

  const toggleRecovery = async () => {
    if (!session) return;
    const next = !recovery;
    setRecovery(next);
    localStorage.setItem(`sharecode:recovery:${session.roomId}`, next ? "on" : "off");
    if (!next) {
      await deleteRoom(session.roomId);
      showToast("Local recovery data deleted");
    } else {
      window.setTimeout(() => void persist(session), 0);
      showToast("Local recovery enabled");
    }
  };

  const uploadFiles = async (list: FileList) => {
    if (!session || isReadOnly) return;
    for (const file of Array.from(list)) {
      const sizeError = sharedFileSizeError(file.size);
      if (sizeError) {
        showToast(`${file.name}: ${sizeError}`);
        continue;
      }
      const id = crypto.randomUUID();
      const transferId = `upload-${id}`;
      setTransfers((current) => [...current, {
        id: transferId,
        fileId: id,
        name: file.name,
        direction: "send",
        transferred: 0,
        total: file.size,
        status: "running",
        startedAt: Date.now(),
      }]);
      try {
        fileSources.current.set(id, file);
        if (file.size <= MAX_BUFFERED_DOWNLOAD_SIZE) {
          void putFile(session.roomId, id, file).catch(() => undefined);
        }
        session.files.set(id, {
          id,
          name: file.name,
          type: file.type || "application/octet-stream",
          size: file.size,
          owner: session.mesh.peerId,
          ownerName: localName,
          providers: [session.mesh.peerId],
          addedAt: Date.now(),
        });
        setLocalFiles((current) => new Set(current).add(id));
        updateTransfer(setTransfers, transferId, { transferred: file.size, status: "done" });
      } catch (error) {
        const message = error instanceof Error ? error.message : `Could not add ${file.name}.`;
        updateTransfer(setTransfers, transferId, { status: "failed", error: message });
        showToast(message);
      }
    }
  };

  const copyDocument = async () => {
    if (!session) return;
    try {
      await navigator.clipboard.writeText(activeText?.toString() || "");
      showToast("Code copied to clipboard");
    } catch {
      showToast("Clipboard access was blocked by this browser.");
    }
  };

  const exportDocument = () => {
    if (!session) return;
    const name = activeMeta?.name || "untitled";
    const language = activeMeta?.language || "text";
    downloadText(activeText?.toString() || "", documentFilename(name, language));
    showToast("Document downloaded");
  };

  const importDocument = async (file?: File) => {
    if (!session || !file || isReadOnly) return;
    if (file.size > MAX_EDITOR_FILE_SIZE) {
      showToast("The collaborative editor accepts text files up to 512 MB. Share larger files as attachments.");
      return;
    }
    if (!activeText) return;
    const estimatedCurrentSize = [...session.codeFiles.entries()].reduce((total, [id, text]) => {
      const recordedSize = session.codeFileMeta.get(id)?.size || 0;
      return total + Math.max(recordedSize, text.length);
    }, 0);
    const replacedSize = activeText.length
      ? 0
      : Math.max(activeMeta?.size || 0, activeText.length);
    if (estimatedCurrentSize - replacedSize + file.size > MAX_PROJECT_SIZE) {
      showToast("This file would exceed the 512 MB collaborative project limit.");
      return;
    }
    const sample = new Uint8Array(await file.slice(0, 8_192).arrayBuffer());
    if (isProbablyBinary(sample)) {
      showToast("This file appears to be binary. Share it as an attachment instead of opening it in the editor.");
      return;
    }
    let targetText = activeText;
    let targetId = activeFileId;
    if (activeText.length) {
      targetId = crypto.randomUUID();
      targetText = new Y.Text();
      session.codeFiles.set(targetId, targetText);
      session.codeFileMeta.set(targetId, {
        name: file.name,
        language: languageFromFilename(file.name),
        createdBy: localName,
        createdAt: Date.now(),
        size: file.size,
      });
      setActiveFileId(targetId);
    }
    importCancelled.current = false;
    importInProgress.current = true;
    (document.activeElement as HTMLElement | null)?.blur();
    cancelPendingSave();
    setImportProgress({
      name: file.name,
      percent: 0,
      bytes: 0,
      characters: 0,
      lines: 1,
      phase: "reading",
    });
    if (!activeText.length) {
      const previous = session.codeFileMeta.get(targetId);
      session.codeFileMeta.set(targetId, {
        name: file.name,
        language: languageFromFilename(file.name),
        createdBy: previous?.createdBy || localName,
        createdAt: previous?.createdAt || Date.now(),
        size: file.size,
      });
    }
    try {
      if (targetText.length) {
        session.logs.push([{
          id: crypto.randomUUID(),
          peerId: session.mesh.peerId,
          author: localName,
          color: localColor,
          action: "delete",
          fromLine: 1,
          toLine: stats.lines,
          text: `[Previous ${stats.lines.toLocaleString()}-line document replaced by imported file]`,
          fileId: targetId,
          fileName: file.name,
          timestamp: Date.now(),
        }]);
        targetText.delete(0, targetText.length);
      }
      let peerSync = Promise.resolve();
      let peerSyncFailed = false;
      const enqueuePeerUpdate = (update: Uint8Array) => {
        peerSync = peerSync
          .then(() => session.mesh.send({ type: "y-update", update: bytesToBase64(update) }))
          .catch(() => { peerSyncFailed = true; });
        return peerSync;
      };
      const reportProgress = (progress: StreamImportProgress) => {
        setImportProgress({
          name: file.name,
          percent: file.size ? Math.min(99, Math.floor((progress.bytesRead / file.size) * 100)) : 99,
          bytes: progress.bytesRead,
          characters: progress.characters,
          lines: progress.lines,
          phase: "reading",
        });
      };
      const result = await streamUtf8Blob(file, {
        chunkCharacters: 1024 * 1024,
        isCancelled: () => importCancelled.current,
        onProgress: reportProgress,
        onChunk: async (value, progress) => {
          let importUpdate: Uint8Array | undefined;
          const captureUpdate = (update: Uint8Array, origin: unknown) => {
            if (origin === STREAM_IMPORT_ORIGIN) importUpdate = update;
          };
          session.doc.on("update", captureUpdate);
          session.doc.transact(() => {
            targetText.insert(targetText.length, value);
          }, STREAM_IMPORT_ORIGIN);
          session.doc.off("update", captureUpdate);
          if (importUpdate) void enqueuePeerUpdate(importUpdate);
          reportProgress(progress);
          // Bound queued peer data without making local disk reads wait for every
          // individual WebRTC frame.
          if (progress.chunks % 4 === 0) await peerSync;
          await new Promise((resolve) => window.setTimeout(resolve, 0));
        },
      });
      setImportProgress((current) => current && { ...current, percent: 99, phase: "syncing" });
      await peerSync;
      setImportProgress((current) => current && { ...current, phase: "verifying" });
      if (result.bytesRead !== file.size || targetText.length < result.characters) {
        throw new Error("The imported content failed its completeness check.");
      }
      let finalUpdate: Uint8Array | undefined;
      const captureFinalUpdate = (update: Uint8Array, origin: unknown) => {
        if (origin === STREAM_IMPORT_ORIGIN) finalUpdate = update;
      };
      session.doc.on("update", captureFinalUpdate);
      session.doc.transact(() => {
        const previous = session.codeFileMeta.get(targetId);
        session.codeFileMeta.set(targetId, {
          name: file.name,
          language: languageFromFilename(file.name),
          createdBy: previous?.createdBy || localName,
          createdAt: previous?.createdAt || Date.now(),
          size: file.size,
        });
        session.logs.push([{
          id: crypto.randomUUID(),
          peerId: session.mesh.peerId,
          author: localName,
          color: localColor,
          action: "insert",
          fromLine: 1,
          toLine: result.lines,
          text: `[Imported ${result.lines.toLocaleString()} lines, ${result.characters.toLocaleString()} characters, and ${result.bytesRead.toLocaleString()} bytes from ${file.name}]`,
          fileId: targetId,
          fileName: file.name,
          timestamp: Date.now(),
        }]);
      }, STREAM_IMPORT_ORIGIN);
      session.doc.off("update", captureFinalUpdate);
      if (finalUpdate) await enqueuePeerUpdate(finalUpdate);
      setImportProgress((current) => current && { ...current, percent: 100, phase: "saving" });
      importInProgress.current = false;
      try {
        await persist(session);
      } catch {
        showToast(`${file.name} imported completely, but browser storage could not cache it.`);
        return;
      }
      showToast(peerSyncFailed
        ? `${file.name} imported completely. A peer may need to reconnect to finish syncing.`
        : `${file.name} imported completely`);
    } catch (error) {
      importInProgress.current = false;
      try {
        await persist(session);
      } catch {
        // The partial document remains usable in memory even when local
        // recovery storage is unavailable.
      }
      showToast(error instanceof DOMException && error.name === "AbortError"
        ? "Import cancelled. The content imported so far remains in the editor."
        : error instanceof Error ? error.message : "This file could not be imported as text.");
    } finally {
      importInProgress.current = false;
      setImportProgress(undefined);
      importCancelled.current = false;
      setRevision((value) => value + 1);
    }
  };

  const addProjectCandidates = async (candidates: ImportCandidate[]) => {
    if (!session || isReadOnly || !candidates.length) return;
    const existing = new Set([...session.codeFileMeta.values()].map((meta) => meta.name.toLowerCase()));
    const currentSize = materializeProject(session.codeFiles, session.codeFileMeta)
      .reduce((total, file) => total + new Blob([file.content]).size, 0);
    const incomingSize = candidates.reduce((total, file) => total + new Blob([file.content]).size, 0);
    if (session.codeFiles.size + candidates.length > MAX_PROJECT_FILES) {
      showToast(`Projects are limited to ${MAX_PROJECT_FILES.toLocaleString()} text files.`);
      return;
    }
    if (currentSize + incomingSize > MAX_PROJECT_SIZE) {
      showToast("This import would exceed the 512 MB collaborative project limit.");
      return;
    }
    let firstId = "";
    session.doc.transact(() => {
      for (const candidate of candidates) {
        let path = sanitizeProjectPath(candidate.name);
        if (existing.has(path.toLowerCase())) {
          const dot = path.lastIndexOf(".");
          const stem = dot > -1 ? path.slice(0, dot) : path;
          const suffix = dot > -1 ? path.slice(dot) : "";
          let copy = 2;
          while (existing.has(`${stem}-${copy}${suffix}`.toLowerCase())) copy += 1;
          path = `${stem}-${copy}${suffix}`;
        }
        existing.add(path.toLowerCase());
        const id = crypto.randomUUID();
        const text = new Y.Text();
        if (candidate.content) text.insert(0, candidate.content);
        session.codeFiles.set(id, text);
        session.codeFileMeta.set(id, {
          name: path,
          language: candidate.language,
          createdBy: localName,
          createdAt: Date.now(),
          size: new Blob([candidate.content]).size,
        });
        if (!firstId) firstId = id;
      }
    }, "project-import");
    if (firstId) setActiveFileId(firstId);
    showToast(`${candidates.length.toLocaleString()} project ${candidates.length === 1 ? "file" : "files"} imported`);
  };

  const isImporting = useCallback(() => importInProgress.current, []);
  const redrawPersistence = useCallback(() => setRevision((value) => value + 1), []);
  const { persist, otherTabs, saveLeader, cancelPendingSave } = useRoomPersistence({
    session,
    recovery,
    isImporting,
    onRedraw: redrawPersistence,
    onSnippet: (project) => { void addProjectCandidates([project]); },
    onToast: showToast,
  });

  const importProjectFiles = async (list: FileList | File[]) => {
    if (isReadOnly) return;
    const candidates: ImportCandidate[] = [];
    const warnings: string[] = [];
    for (const file of Array.from(list)) {
      if (file.name.toLowerCase().endsWith(".zip")) {
        await importZip(file);
        continue;
      }
      try {
        candidates.push(await readTextProjectFile(file));
      } catch (error) {
        warnings.push(error instanceof Error ? error.message : `${file.name} was skipped.`);
      }
    }
    if (warnings.length) setProjectWarnings((current) => [...current, ...warnings].slice(-20));
    await addProjectCandidates(candidates);
  };

  const importZip = async (file: File) => {
    if (isReadOnly || !session) return;
    try {
      const result = await importProjectZip(file);
      setProjectWarnings((current) => [...current, ...result.warnings].slice(-20));
      await addProjectCandidates(result.files);
      if (result.manifest) session.meta.set("projectManifest", {
        ...result.manifest,
        version: 1,
        updatedAt: Date.now(),
      });
    } catch (error) {
      showToast(error instanceof Error ? error.message : "The ZIP project could not be imported.");
    }
  };

  const createProjectFile = (path?: string) => {
    if (isReadOnly || !session) return;
    const requested = path ?? window.prompt("File path (for example: src/app.js)");
    if (!requested) return;
    const name = sanitizeProjectPath(requested);
    const id = crypto.randomUUID();
    session.codeFiles.set(id, new Y.Text());
    session.codeFileMeta.set(id, {
      name,
      language: languageFromFilename(name),
      createdBy: localName,
      createdAt: Date.now(),
      size: 0,
    });
    setActiveFileId(id);
  };

  const renameProjectFile = (id: string) => {
    if (isReadOnly || !session) return;
    const meta = session.codeFileMeta.get(id);
    if (!meta) return;
    const requested = window.prompt("Rename file or move it to another folder", meta.name);
    if (!requested) return;
    const name = sanitizeProjectPath(requested);
    session.codeFileMeta.set(id, { ...meta, name, language: languageFromFilename(name) });
  };

  const duplicateProjectFile = (id: string) => {
    if (isReadOnly || !session) return;
    const meta = session.codeFileMeta.get(id);
    const source = session.codeFiles.get(id);
    if (!meta || !source) return;
    const dot = meta.name.lastIndexOf(".");
    const name = `${dot > -1 ? meta.name.slice(0, dot) : meta.name}-copy${dot > -1 ? meta.name.slice(dot) : ""}`;
    const nextId = crypto.randomUUID();
    const text = new Y.Text();
    if (source.length) text.insert(0, source.toString());
    session.codeFiles.set(nextId, text);
    session.codeFileMeta.set(nextId, { ...meta, name, createdBy: localName, createdAt: Date.now() });
    setActiveFileId(nextId);
  };

  const deleteProjectFile = (id: string) => {
    if (!session) return;
    if (isReadOnly || session.codeFiles.size <= 1) {
      if (session.codeFiles.size <= 1) showToast("A project must keep at least one file.");
      return;
    }
    const meta = session.codeFileMeta.get(id);
    if (!window.confirm(`Delete ${meta?.name || "this file"} for every peer?`)) return;
    session.codeFiles.delete(id);
    session.codeFileMeta.delete(id);
    if (activeFileId === id) setActiveFileId(session.codeFileMeta.keys().next().value || "main");
  };

  const runAnalysis = async () => {
    setAnalyzing(true);
    try {
      setAnalysisReport(await analyzeCode(activeText?.toString() || "", activeMeta?.language || "text"));
    } catch (error) {
      showToast(error instanceof Error ? error.message : "Analysis failed.");
    } finally {
      setAnalyzing(false);
    }
  };

  const formatActiveFile = async () => {
    if (isReadOnly || !session) {
      showToast("This invite is read only.");
      return;
    }
    try {
      const formatted = await formatCode(activeText?.toString() || "", activeMeta?.language || "text", tabSize);
      session.doc.transact(() => {
        if (activeText?.length) activeText.delete(0, activeText.length);
        if (formatted) activeText?.insert(0, formatted);
      }, "format");
      showToast("File formatted locally");
    } catch (error) {
      showToast(error instanceof Error ? error.message : "This file could not be formatted.");
    }
  };

  const clearDocument = () => {
    if (!session || isReadOnly || !activeText?.length || !window.confirm("Clear the current collaborative file for everyone?")) return;
    const removed = activeText.toString();
    session.doc.transact(() => {
      session.logs.push([{
        id: crypto.randomUUID(), peerId: session.mesh.peerId, author: localName, color: localColor,
        fileId: activeFileId, fileName: activeMeta?.name || "untitled",
        action: "delete", fromLine: 1, toLine: documentStats(removed).lines, text: removed, timestamp: Date.now(),
      }]);
      activeText.delete(0, activeText.length);
    });
    showToast("Editor cleared");
  };

  const createNewRoom = () => {
    if (
      session?.text.length &&
      !window.confirm("Create a new room? Your current room remains available from its recovery link.")
    ) {
      return;
    }
    const roomId = newRoomId();
    sessionStorage.setItem(`p2p-share:created-room:${roomId}`, "yes");
    location.href = roomUrl(roomId);
  };

  const savePreferences = () => {
    const trimmedName = nameDraft.trim();
    if (trimmedName && requiresDisplayName(trimmedName)) {
      showToast("Choose a personal name that does not contain “Guest”.");
      return;
    }
    const nextName = trimmedName || localName;
    sessionStorage.setItem("sharecode:guest-name", nextName);
    localStorage.setItem("sharecode:font-size", String(fontSize));
    localStorage.setItem("sharecode:line-wrap", lineWrap ? "on" : "off");
    localStorage.setItem("sharecode:theme", appTheme);
    localStorage.setItem("sharecode:accent-theme", accentTheme);
    localStorage.setItem("sharecode:editor-theme", editorTheme);
    localStorage.setItem("sharecode:tab-size", String(tabSize));
    localStorage.setItem("sharecode:keybinding", keyBinding);
    localStorage.setItem("sharecode:minimap", minimap ? "on" : "off");
    setLocalName(nextName);
    setNameDraft(nextName);
    void session?.mesh.sendToConnected({
      type: "presence",
      peerId: session.mesh.peerId,
      name: nextName,
      color: localColor,
      access: accessModeRef.current,
      owner: session.owner,
      seenAt: Date.now(),
    });
    setSecurityOpen(false);
    showToast("Preferences saved");
  };

  const completeOnboarding = () => {
    const nextName = nameDraft.trim();
    if (nextName.length < 2) {
      setOnboardingError("Enter at least 2 characters.");
      return;
    }
    if (requiresDisplayName(nextName)) {
      setOnboardingError("Choose a personal name that does not contain “Guest”.");
      return;
    }
    sessionStorage.setItem("sharecode:guest-name", nextName);
    needsOnboarding.current = false;
    if (session?.owner) {
      session.doc.transact(() => {
        session.meta.set("creatorName", nextName);
        const initialMeta = session.codeFileMeta.get("main");
        if (initialMeta) {
          session.codeFileMeta.set("main", {
            ...initialMeta,
            createdBy: nextName,
          });
        }
      }, "creator-onboarding");
    }
    setLocalName(nextName);
    setNameDraft(nextName);
    setOnboardingError("");
    setOnboardingOpen(false);
    void session?.mesh.sendToConnected({
      type: "presence",
      peerId: session.mesh.peerId,
      name: nextName,
      color: localColor,
      access: accessModeRef.current,
      owner: session.owner,
      seenAt: Date.now(),
    });
    if (boot?.inviteToken) setShareOpen(true);
  };

  const sendChatMessage = (text: string) => {
    const value = text.trim();
    if (!value || !session) return;
    session.messages.push([{
      id: crypto.randomUUID(),
      peerId: session.mesh.peerId,
      sender: localName,
      color: localColor,
      text: value.slice(0, 2000),
      sentAt: Date.now(),
    }]);
    const overflow = session.messages.length - 500;
    if (overflow > 0) session.messages.delete(0, overflow);
  };

  const runCode = async (stdin: string) => {
    if (!session) return;
    const language = activeMeta?.language || "text";
    const running = emptyRunResult(session.mesh.peerId, localName, language);
    session.runner.set("result", running);
    try {
      const projectFiles = materializeProject(session.codeFiles, session.codeFileMeta);
      const activeFile = projectFiles.find((file) => file.id === activeFileId);
      if (!activeFile) throw new Error("Select a file to run.");
      const output = await runBrowserCode(activeFile, projectFiles, stdin);
      session.runner.set("result", {
        ...running,
        ...output,
        status: output.stderr ? "error" : "success",
      } satisfies RunResult);
    } catch (error) {
      const timeout = error instanceof DOMException && error.name === "TimeoutError";
      session.runner.set("result", {
        ...running,
        status: timeout ? "timeout" : "error",
        stderr: error instanceof Error ? error.message : "Execution failed.",
        durationMs: Date.now() - running.timestamp,
      } satisfies RunResult);
    }
  };

  const startCall = async (mode: "audio" | "video") => {
    if (!session) return;
    if (session.mesh.peerCount > 8) {
      showToast("Calls support up to 9 directly connected participants. Collaboration remains available to the full room.");
      return;
    }
    setCallError("");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
        video: mode === "video" ? { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: "user" } : false,
      });
      cameraStream.current = stream;
      callModeRef.current = mode;
      setLocalStream(stream);
      setCallMode(mode);
      setMuted(false);
      setCameraOff(false);
      await session.mesh.setLocalMedia(stream);
      await session.mesh.send({
        type: "call-state",
        peerId: session.mesh.peerId,
        name: localName,
        mode,
        active: true,
      });
    } catch (error) {
      const message = mediaCaptureMessage(error, "call");
      setCallError(message);
      showToast(message);
    }
  };

  const stopScreenShare = async () => {
    const display = screenStream.current;
    if (!display) return;
    screenStream.current = undefined;
    display.getTracks().forEach((track) => track.stop());
    const source = cameraStream.current;
    source?.getVideoTracks().forEach((track) => { track.enabled = !cameraOff; });
    const restored = source
      ? new MediaStream(callTracks(source, callModeRef.current === "video" ? source : undefined))
      : undefined;
    setLocalStream(restored);
    setScreenSharing(false);
    setCallError("");
    await session?.mesh.setLocalMedia(restored);
    await session?.mesh.send({
      type: "call-state",
      peerId: session.mesh.peerId,
      name: localName,
      mode: callModeRef.current,
      active: true,
      sharing: false,
    });
  };

  const startScreenShare = async () => {
    if (!session || screenStream.current) return;
    if (session.mesh.peerCount > 8) {
      showToast("Calls support up to 9 directly connected participants. Collaboration remains available to the full room.");
      return;
    }
    if (!navigator.mediaDevices?.getDisplayMedia) {
      const message = "This browser does not support screen sharing.";
      setCallError(message);
      showToast(message);
      return;
    }
    setCallError("");
    let display: MediaStream | undefined;
    let createdSource: MediaStream | undefined;
    let captureAction: "call" | "screen" = "screen";
    try {
      display = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      const presentationTrack = display.getVideoTracks()[0];
      if (!presentationTrack) throw new DOMException("No screen was selected.", "NotFoundError");
      let source = cameraStream.current || localStream;
      if (!source) {
        captureAction = "call";
        createdSource = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true },
          video: false,
        });
        source = createdSource;
        cameraStream.current = source;
        callModeRef.current = "audio";
        setCallMode("audio");
        setMuted(false);
        setCameraOff(false);
      }
      screenStream.current = display;
      cameraStream.current?.getVideoTracks().forEach((track) => { track.enabled = false; });
      const presentation = new MediaStream(callTracks(source, display));
      setLocalStream(presentation);
      setScreenSharing(true);
      await session.mesh.setLocalMedia(presentation);
      await session.mesh.send({
        type: "call-state",
        peerId: session.mesh.peerId,
        name: localName,
        mode: callModeRef.current,
        active: true,
        sharing: true,
      });
      presentationTrack.addEventListener("ended", () => void stopScreenShare(), { once: true });
    } catch (error) {
      display?.getTracks().forEach((track) => track.stop());
      screenStream.current = undefined;
      if (createdSource) {
        createdSource.getTracks().forEach((track) => track.stop());
        cameraStream.current = undefined;
        callModeRef.current = undefined;
        setCallMode(undefined);
      }
      const source = cameraStream.current;
      source?.getVideoTracks().forEach((track) => { track.enabled = !cameraOff; });
      const restored = source
        ? new MediaStream(callTracks(source, callModeRef.current === "video" ? source : undefined))
        : localStream;
      setLocalStream(restored);
      setScreenSharing(false);
      await session.mesh.setLocalMedia(restored).catch(() => undefined);
      const message = mediaCaptureMessage(error, captureAction);
      setCallError(message);
      showToast(message);
    }
  };

  const leaveCall = () => {
    const display = screenStream.current;
    screenStream.current = undefined;
    display?.getTracks().forEach((track) => track.stop());
    const camera = cameraStream.current;
    cameraStream.current = undefined;
    camera?.getTracks().forEach((track) => track.stop());
    void session?.mesh.setLocalMedia();
    void session?.mesh.send({
      type: "call-state",
      peerId: session.mesh.peerId,
      name: localName,
      mode: callMode,
      active: false,
    });
    setLocalStream(undefined);
    setRemoteStreams(new Map());
    setSharingPeerIds(new Set());
    setCallMode(undefined);
    callModeRef.current = undefined;
    setMuted(false);
    setCameraOff(false);
    setScreenSharing(false);
    setCallError("");
  };

  const downloadFile = async (file: SharedFile, queuedTransferId?: string, bypassQueue = false) => {
    if (!session) return;
    if (!bypassQueue && transfersRef.current.filter((transfer) => transfer.status === "running").length >= MAX_ACTIVE_TRANSFERS) {
      const transferId = queuedTransferId || crypto.randomUUID();
      pendingDownloadQueue.current.push({ file, transferId, priority: "normal" });
      setTransfers((current) => [...current.filter((transfer) => transfer.id !== transferId), {
        id: transferId,
        fileId: file.id,
        name: file.name,
        direction: "receive",
        transferred: 0,
        total: file.size,
        status: "queued",
        startedAt: Date.now(),
        phase: "negotiating",
        priority: "normal",
      }]);
      showToast(`${file.name} added to the transfer queue`);
      return;
    }
    const sizeError = sharedFileSizeError(file.size);
    if (sizeError) {
      showToast(`${file.name}: ${sizeError}`);
      return;
    }
    const local = fileSources.current.get(file.id) || await getFile(session.roomId, file.id);
    if (local) {
      const url = URL.createObjectURL(local);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = file.name;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
      return;
    }
    const providers = file.providers?.length ? file.providers : [file.owner];
    const priorTransfer = transfersRef.current.find((item) =>
      item.fileId === file.id
      && item.direction === "receive"
      && item.status === "failed"
      && sinks.current.has(item.id)
      && !sinks.current.get(item.id)?.writable,
    );
    const resumeProvider = priorTransfer?.peerId && session.mesh.isPeerConnected(priorTransfer.peerId)
      ? priorTransfer.peerId
      : undefined;
    const resumableSink = resumeProvider && priorTransfer ? sinks.current.get(priorTransfer.id) : undefined;
    const candidates = [
      ...(resumeProvider ? [resumeProvider] : []),
      ...providers.filter((peerId) => peerId !== session.mesh.peerId && peerId !== resumeProvider),
    ];
    const connectCandidate = async (candidate: string) => {
      if (session.mesh.isPeerConnected(candidate)) return candidate;
      await session.mesh.createPeerOffer(candidate);
      if (!await session.mesh.waitForPeer(candidate, 20_000)) throw new Error("Provider route timed out.");
      return candidate;
    };
    let provider: string | undefined;
    try {
      // Race a small bounded set so a stale provider cannot delay a healthy one.
      provider = await Promise.any(candidates.slice(0, 3).map(connectCandidate));
    } catch {
      provider = undefined;
    }
    if (!provider) {
      showToast("No peer with this file is online. Try again when a provider reconnects.");
      return;
    }
    if (!resumableSink && priorTransfer) {
      sinks.current.delete(priorTransfer.id);
      await deleteTransferChunks(session.roomId, priorTransfer.id);
    }
    const transferId = priorTransfer?.id || queuedTransferId || crypto.randomUUID();
    let writable: WritableFileLike | undefined;
    let fileHandle: FileHandleLike | undefined = resumableSink?.fileHandle;
    const requiresDirectDisk = file.size > MAX_BUFFERED_DOWNLOAD_SIZE;
    if (requiresDirectDisk && !fileHandle && !("showSaveFilePicker" in window)) {
      showToast("Files over 256 MB require Chrome or Edge desktop so they can stream directly to disk.");
      return;
    }
    const pickerWindow = window as FileSystemPickerWindow;
    if (resumableSink && fileHandle) {
      const permission = await fileHandle.queryPermission?.({ mode: "readwrite" });
      const granted = permission === "granted" || !fileHandle.requestPermission
        || await fileHandle.requestPermission({ mode: "readwrite" }) === "granted";
      if (!granted) {
        showToast("Permission to resume the selected download was denied.");
        return;
      }
      writable = await fileHandle.createWritable();
      if (writable.seek) await writable.seek(resumableSink.receivedBytes);
      resumableSink.writable = writable;
    } else if (!resumableSink && pickerWindow.showSaveFilePicker) {
      try {
        const handle = await pickerWindow.showSaveFilePicker({ suggestedName: file.name });
        fileHandle = handle;
        writable = await handle.createWritable();
      } catch (error) {
        if ((error as DOMException).name === "AbortError") return;
        if (requiresDirectDisk) {
          showToast("A writable destination is required for files over 256 MB.");
          return;
        }
      }
    }
    if (resumableSink) {
      resumableSink.startedAt = Date.now();
      resumableSink.lastProgressAt = 0;
    } else {
      sinks.current.set(transferId, {
        file,
        transferId,
        writable,
        chain: Promise.resolve(),
        chunkDigests: [],
        expectedIndex: 0,
        receivedBytes: 0,
        fileHandle,
        lastProgressAt: 0,
        startedAt: Date.now(),
      });
    }
    const resumeFrom = resumableSink?.expectedIndex || 0;
    setTransfers((current) => [
      ...current.filter((item) => item.id !== transferId),
      {
        id: transferId,
        fileId: file.id,
        name: file.name,
        direction: "receive",
        transferred: resumableSink?.receivedBytes || 0,
        total: file.size,
        status: "running",
        startedAt: Date.now(),
        phase: "negotiating",
        peerId: provider,
      },
    ]);
    await session.mesh.sendTo(provider, {
      type: "file-request",
      target: provider,
      fileId: file.id,
      transferId,
      resumeFrom,
      resumeChunkSize: resumableSink?.chunkSize,
    });
    window.setTimeout(() => {
      const transfer = transfersRef.current.find((item) => item.id === transferId);
      if (transfer?.status !== "running" || transfer.phase !== "negotiating") return;
      void cancelTransfer(transferId, "The provider did not acknowledge the direct transfer.");
    }, 45_000);
  };

  useEffect(() => {
    if (!session || !pendingDownloadQueue.current.length) return;
    const active = transfersRef.current.filter((transfer) => transfer.status === "running").length;
    if (active >= MAX_ACTIVE_TRANSFERS) return;
    pendingDownloadQueue.current.sort((a, b) => ({ high: 0, normal: 1, low: 2 }[a.priority] - { high: 0, normal: 1, low: 2 }[b.priority]));
    const next = pendingDownloadQueue.current.shift();
    if (!next) return;
    void downloadFile(next.file, next.transferId, true);
  }, [session, transfers]);

  const cancelTransfer = async (transferId: string, reason = "Transfer cancelled.") => {
    const transfer = transfersRef.current.find((item) => item.id === transferId);
    if (!transfer || !["queued", "running"].includes(transfer.status)) return;
    if (transfer.status === "queued") {
      pendingDownloadQueue.current = pendingDownloadQueue.current.filter((item) => item.transferId !== transferId);
      updateTransfer(setTransfers, transferId, { status: "failed", error: reason });
      showToast(reason);
      return;
    }
    cancelledTransfers.current.add(transferId);
    outgoingTransferKeys.current.delete(transferId);
    const sink = sinks.current.get(transferId);
    if (sink?.writable?.abort) await sink.writable.abort().catch(() => undefined);
    sinks.current.delete(transferId);
    await deleteTransferChunks(session?.roomId || "", transferId);
    await deleteTransferState(session?.roomId || "", transferId);
    updateTransfer(setTransfers, transferId, { status: "failed", error: reason });
    if (session && transfer.peerId && session.mesh.isPeerConnected(transfer.peerId)) {
      await session.mesh.sendTo(transfer.peerId, {
        type: "file-cancel",
        target: transfer.peerId,
        transferId,
      }).catch(() => undefined);
    }
    showToast(reason);
  };

  const setTransferPriority = (transferId: string, priority: "high" | "normal" | "low") => {
    pendingDownloadQueue.current = pendingDownloadQueue.current.map((item) => item.transferId === transferId ? { ...item, priority } : item);
    updateTransfer(setTransfers, transferId, { priority });
  };

  const requestEditAccess = async () => {
    if (!session || !isReadOnly || editAccessRequestPending) return;
    const editPeers = session.mesh.connectedPeerIds.filter((peerId) =>
      peerPoliciesRef.current.get(peerId) === "edit"
      || presences.some((presence) => presence.peerId === peerId && presence.access === "edit"),
    );
    if (!editPeers.length) {
      showToast("No connected edit-capable peer is available.");
      return;
    }
    const requestId = crypto.randomUUID();
    setEditAccessRequestPending(true);
    await Promise.all(editPeers.map((peerId) => session.mesh.sendTo(peerId, {
      type: "access-request",
      target: peerId,
      requestId,
      name: localNameRef.current,
    }).catch(() => undefined)));
    showToast("Edit access request sent");
  };

  const decideEditAccessRequest = async (request: EditAccessRequest, approved: boolean) => {
    if (!session || isReadOnly) return;
    setEditAccessRequests((current) => current.filter((item) => item.requestId !== request.requestId));
    await session.mesh.sendTo(request.peerId, {
      type: approved ? "access-change" : "access-request-result",
      target: request.peerId,
      ...(approved ? { access: "edit" } : { approved: false }),
    }).catch((error) => showToast(error instanceof Error ? error.message : "Could not respond to the access request."));
    if (approved) showToast(`${request.name} can edit now`);
  };

  const previewSharedFile = async (file: SharedFile) => {
    if (!session) return;
    const blob = fileSources.current.get(file.id) || await getFile(session.roomId, file.id);
    if (!blob) {
      showToast("Download this file before previewing it.");
      return;
    }
    setPreviewFile({ file, blob });
  };

  const shareFileInvite = async (file: SharedFile) => {
    if (!session) return;
    setShareBusy(true);
    setShareError("");
    try {
      const token = await session.mesh.createInvite(session.locked, session.salt, "read");
      const url = `${location.origin}${location.pathname}#invite=${encodeURIComponent(token)}`;
      setInviteLink(url);
      setShareOpen(true);
      const text = `${localName} shared “${file.name}” (${(file.size / 1024 / 1024).toFixed(1)} MB) through p2p-share. This one-time read-only invite connects your browsers directly so you can request the file.`;
      const nativeShare = navigator.share;
      if (typeof nativeShare === "function") await nativeShare.call(navigator, { title: `Shared file: ${file.name}`, text, url });
      else {
        await navigator.clipboard.writeText(`${text}\n${url}`);
        showToast("File invite copied");
      }
    } catch (error) {
      if ((error as DOMException).name !== "AbortError") {
        const message = error instanceof Error ? error.message : "This browser could not create the file invite.";
        setShareError(message);
        showToast(message);
      }
    } finally {
      setShareBusy(false);
    }
  };

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "p") {
        event.preventDefault();
        setCommandOpen((value) => !value);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        if (!session) return;
        const name = activeMeta?.name || "untitled";
        const language = activeMeta?.language || "text";
        downloadText(activeText?.toString() || "", documentFilename(name, language));
        showToast("Document downloaded");
      }
    };
    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, [activeMeta, activeText, session, showToast]);

  const createLocalSnapshot = async () => {
    if (!session || !recovery) {
      showToast("Enable Local recovery before creating snapshots.");
      return;
    }
    const name = window.prompt("Snapshot name", `Snapshot ${new Date().toLocaleString()}`)?.trim();
    if (!name) return;
    try {
      const cipher = await encryptBytes(Y.encodeStateAsUpdate(session.doc), session.key);
      await putSnapshot({
        roomId: session.roomId,
        snapshotId: crypto.randomUUID(),
        name,
        ...cipher,
        createdAt: Date.now(),
      });
      showToast(`Snapshot “${name}” saved locally`);
    } catch (error) {
      showToast(error instanceof Error ? error.message : "Could not save the local snapshot.");
    }
  };

  const restoreLocalSnapshot = async () => {
    if (!session || !recovery) {
      showToast("Enable Local recovery before restoring snapshots.");
      return;
    }
    try {
      const snapshots = (await getSnapshots(session.roomId)).sort((a, b) => b.createdAt - a.createdAt);
      if (!snapshots.length) {
        showToast("No local snapshots exist for this room.");
        return;
      }
      const listing = snapshots.map((snapshot, index) => `${index + 1}. ${snapshot.name} (${new Date(snapshot.createdAt).toLocaleString()})`).join("\n");
      const selected = Number.parseInt(window.prompt(`Choose a snapshot number:\n\n${listing}`, "1") || "", 10);
      const snapshot = Number.isInteger(selected) ? snapshots[selected - 1] : undefined;
      if (!snapshot) return;
      if (!window.confirm(`Restore “${snapshot.name}”? Current collaborative changes will be replaced for every peer.`)) return;
      const update = await decryptBytes({ payload: snapshot.payload, iv: snapshot.iv }, session.key);
      Y.applyUpdate(session.doc, update, "snapshot-restore");
      showToast(`Restored “${snapshot.name}”`);
    } catch (error) {
      showToast(error instanceof Error ? error.message : "Could not restore the local snapshot.");
    }
  };

  const postRoomAnnouncement = () => {
    if (!session?.owner) {
      showToast("Only the room owner can post announcements.");
      return;
    }
    const text = window.prompt("Room announcement")?.trim();
    if (!text) return;
    session.meta.set("announcement", {
      text: text.slice(0, 280),
      author: localNameRef.current,
      at: Date.now(),
    } satisfies RoomAnnouncement);
    showToast("Room announcement posted");
  };

  const announceCursor = useCallback((selection: { anchor: number; head: number }) => {
    localCursorRef.current = selection;
    if (!session) return;
    void session.mesh.sendToConnected({
      type: "presence",
      peerId: session.mesh.peerId,
      name: localNameRef.current,
      color: localColor,
      access: accessModeRef.current,
      owner: session.owner,
      fileId: activeFileIdRef.current,
      cursor: { fileId: activeFileIdRef.current, ...selection },
      seenAt: Date.now(),
    });
  }, [localColor, session]);

  const commands = useMemo<Command[]>(() => [
    { id: "find", label: "Find and replace", detail: "Search text or regular expressions in the active file", shortcut: "Ctrl F", run: () => window.dispatchEvent(new CustomEvent("p2p-editor-command", { detail: "find" })) },
    { id: "format", label: "Format active file", detail: "Use the browser worker formatter", shortcut: "Shift Alt F", run: () => void formatActiveFile() },
    { id: "analyze", label: "Analyze active file", detail: "Run diagnostics, TODO, dependency and complexity checks", run: () => { setWorkbenchOpen(true); void runAnalysis(); } },
    { id: "preview", label: "Open safe preview", detail: "Preview this project in an isolated sandbox", run: () => setWorkbenchOpen(true) },
    { id: "new-file", label: "Create project file", detail: "Add a collaborative file or path", run: () => createProjectFile() },
    { id: "project", label: "Toggle project explorer", detail: "Show the project file tree and manifest", run: () => setProjectOpen((value) => !value) },
    { id: "files", label: "Share files", detail: "Upload, preview, request, and monitor direct peer transfers", run: () => setFilesOpen(true) },
    { id: "share", label: "Invite a peer", detail: "Create editable or read-only invite links and QR codes", run: () => setShareOpen(true) },
    { id: "settings", label: "Editor settings", detail: "Theme, font, tab width, minimap and keybindings", run: () => setSecurityOpen(true) },
    { id: "connection-logs", label: "Open connection diagnostics", detail: "Inspect connection logs and copy a diagnostic report", run: () => setConnectionLogsOpen(true) },
    { id: "snapshot-create", label: "Create local snapshot", detail: "Save an encrypted restore point in this browser", run: () => void createLocalSnapshot() },
    { id: "snapshot-restore", label: "Restore local snapshot", detail: "Choose an encrypted local room restore point", run: () => void restoreLocalSnapshot() },
    { id: "announcement", label: "Post room announcement", detail: "Show a short message to everyone in this room", run: postRoomAnnouncement },
  ], [activeMeta, activeText, createLocalSnapshot, formatActiveFile, isReadOnly, postRoomAnnouncement, restoreLocalSnapshot, runAnalysis, session, tabSize]);

  const navigateToRoom = (value: string, password?: string) => {
    const input = value.trim();
    if (!input) return "Enter a room ID or invite link.";
    try {
      let roomId: string | undefined;
      let inviteToken: string | undefined;
      let access: AccessMode | undefined;
      if (/^https?:\/\//i.test(input)) {
        const url = new URL(input);
        const hash = new URLSearchParams(url.hash.replace(/^#/, ""));
        inviteToken = hash.get("invite") || undefined;
        roomId = hash.get("room") || decodeURIComponent(url.pathname).replace(/^\/+|\/+$/g, "") || undefined;
        const requestedAccess = hash.get("access") || url.searchParams.get("access");
        access = requestedAccess === "read" ? "read" : requestedAccess === "edit" ? "edit" : undefined;
      } else if (input.startsWith("#")) {
        const hash = new URLSearchParams(input.replace(/^#/, ""));
        inviteToken = hash.get("invite") || undefined;
        roomId = hash.get("room") || undefined;
        const requestedAccess = hash.get("access");
        access = requestedAccess === "read" ? "read" : requestedAccess === "edit" ? "edit" : undefined;
      } else {
        roomId = input.replace(/^room=/, "");
      }
      if (inviteToken) {
        location.href = `${location.origin}/#invite=${encodeURIComponent(inviteToken)}`;
        return;
      }
      if (!roomId || !/^[A-Za-z0-9_-]{3,64}$/.test(roomId)) {
        return "Use 3–64 letters, numbers, underscores, or hyphens for the room ID.";
      }
      if (password) sessionStorage.setItem(`p2p-share:pending-password:${roomId}`, password);
      location.href = roomUrl(roomId, access);
      return;
    } catch {
      return "Enter a valid room ID or p2p-share invitation link.";
    }
  };

  if (landingOpen) {
    return (
      <LandingPage
        onCreate={(customRoomId, roomPassword) => {
          const roomId = customRoomId?.trim() || newRoomId();
          if (!/^[A-Za-z0-9_-]{3,64}$/.test(roomId)) {
            return "Use 3–64 letters, numbers, underscores, or hyphens for a custom room ID.";
          }
          if (roomPassword && roomPassword.length < 8) {
            return "Use at least 8 characters for a room password.";
          }
          sessionStorage.setItem(`p2p-share:created-room:${roomId}`, "yes");
          if (roomPassword) {
            sessionStorage.setItem(`p2p-share:create-password:${roomId}`, roomPassword);
          }
          setLandingOpen(false);
          location.href = roomUrl(roomId);
          return;
        }}
        onOpen={navigateToRoom}
      />
    );
  }

  if (!ready || !session) {
    return (
      <main className="loading-screen">
        <div className="brand-mark"><img src="./logo.png" alt="" /></div>
        <span>{unlockOpen ? "Private room" : "Preparing your room…"}</span>
        <Dialog
          open={unlockOpen}
          title="Unlock private room"
          description="The password stays in this tab and is used to derive the room encryption key."
          closeable={false}
        >
          <div className="dialog-body stack">
            <div className="field-group">
              <label htmlFor="unlock-password">Room password</label>
              <input
                id="unlock-password"
                autoFocus
                type="password"
                value={unlockPassword}
                onChange={(event) => setUnlockPassword(event.target.value)}
                onKeyDown={(event) => event.key === "Enter" && void unlock()}
              />
            </div>
            <button className="primary-button" onClick={() => void unlock()}>Unlock room</button>
            {unlockError && <p className="form-error" role="alert">{unlockError}</p>}
          </div>
        </Dialog>
      </main>
    );
  }

  const name = activeMeta?.name || "untitled";
  const language = activeMeta?.language || "text";
  const totalProjectSize = [...session.codeFiles.entries()].reduce((total, [id, text]) => {
    const recordedSize = session.codeFileMeta.get(id)?.size || 0;
    return total + Math.max(recordedSize, text.length);
  }, 0);
  const manifest = session.meta.get("projectManifest") as ProjectManifest;
  const announcement = session.meta.get("announcement") as RoomAnnouncement | undefined;
  // Workbench tools require complete strings. Keep those copies out of the
  // normal editor render path, especially while a large import is streaming.
  const projectFiles = workbenchOpen
    ? materializeProject(session.codeFiles, session.codeFileMeta)
    : [];
  const activeProjectFile = projectFiles.find((file) => file.id === activeFileId) || projectFiles[0];
  const sharedFiles = [...session.files.values()].sort((a, b) => b.addedAt - a.addedAt);
  const activePeerNames = new Map<string, string[]>();
  presences.forEach((presence) => {
    if (!presence.fileId) return;
    activePeerNames.set(presence.fileId, [
      ...(activePeerNames.get(presence.fileId) || []),
      presence.name,
    ]);
  });
  const remoteSelections = presences
    .filter((presence) => presence.cursor?.fileId === activeFileId && presence.peerId !== session.mesh.peerId)
    .map((presence) => ({
      peerId: presence.peerId,
      name: presence.name,
      color: presence.color,
      anchor: presence.cursor!.anchor,
      head: presence.cursor!.head,
    }));
  const allPresence: Presence[] = [
    {
      peerId: session.mesh.peerId,
      name: localName,
      color: localColor,
      lastSeen: Date.now(),
      local: true,
      owner: session.owner,
      access: accessMode,
    },
    ...presences,
  ];

  const connectionStatus = !online ? "Offline" : peerCount ? "Connected" : "Connecting";

  return (
    <div
      className={`app ${dark ? "dark" : "light"} ${importProgress ? "importing" : ""}`}
      data-accent={accentTheme}
      data-active-panel={activeWorkspacePanel || "none"}
      data-revision={revision}
    >
      <header className="topbar">
        <button className="brand" onClick={() => setFilesOpen((value) => !value)} aria-label="Toggle shared files" aria-pressed={filesOpen}>
          <span className="brand-mark"><img src="./logo.png" alt="" /></span>
          <span>p2p-share</span>
        </button>
        <div className="document-name">
          <span className="save-dot" title={recovery ? "Saved locally" : "Ephemeral mode"} />
          <input
            aria-label="Document name"
            value={name}
            readOnly={isReadOnly || Boolean(importProgress)}
            onChange={(event) => session.codeFileMeta.set(activeFileId, {
              ...(activeMeta || { language: "text", createdBy: localName, createdAt: Date.now() }),
              name: event.target.value,
            })}
          />
        </div>
        <div className="topbar-actions">
          <div className="presence-stack" aria-label={`${peerCount} direct peer routes`}>
            {allPresence.slice(0, 4).map((presence) => (
              <button
                key={presence.peerId}
                className="avatar"
                title={`${presence.name}${presence.local ? " (you)" : ""}`}
                style={{ background: presence.color }}
                aria-label={presence.local ? `${presence.name} (you)` : `Follow ${presence.name}`}
                aria-pressed={followPeerId === presence.peerId}
                onClick={() => setFollowPeerId(presence.local || followPeerId === presence.peerId ? undefined : presence.peerId)}
              >
                {presence.name.slice(0, 1).toUpperCase()}
              </button>
            ))}
          </div>
          <div className="connection-status-group">
            <button className="status-pill" onClick={() => setShareOpen(true)}>
              <span className={`status-dot ${peerCount ? "online" : ""}`} />
              {connectionStatus === "Connected"
                ? `${peerCount} ${peerCount === 1 ? "route" : "routes"}`
                : connectionStatus}
            </button>
            <button
              className="icon-button connection-log-button"
              onClick={() => setConnectionLogsOpen(true)}
              aria-label="Open connection logs"
              title="Connection logs"
            >
              <Icon name="history" />
            </button>
          </div>
          <button className="icon-button mobile-command-button" onClick={() => setCommandOpen(true)} aria-label="Open command palette" title="Command palette">
            <Icon name="search" />
          </button>
          <div className="desktop-tools">
            <button className="icon-button top-icon" onClick={() => setFilesOpen((value) => !value)} aria-label="Open direct file sharing" aria-pressed={filesOpen} title="Share files">
              <Icon name="attachment" />
            </button>
            <button className="icon-button top-icon" onClick={() => setProjectOpen((value) => !value)} aria-label="Toggle project explorer" aria-pressed={projectOpen} title="Project explorer">
              <Icon name="folder" />
            </button>
            <button className="icon-button top-icon" onClick={() => setWorkbenchOpen((value) => !value)} aria-label="Open local developer workbench" aria-pressed={workbenchOpen} title="Analyze & preview">
              <Icon name="braces" />
            </button>
            <button className="icon-button top-icon" onClick={() => setCommandOpen(true)} aria-label="Open command palette" title="Command palette (Ctrl+Shift+P)">
              <Icon name="search" />
            </button>
            <button className="icon-button top-icon" onClick={openCall} aria-label="Open audio or video call" title="Room call">
              <Icon name="video" />
            </button>
            <button className="icon-button top-icon" onClick={() => setRunnerOpen((value) => !value)} aria-label="Open code runner" aria-pressed={runnerOpen} title="Run code">
              <Icon name="play" />
            </button>
            <button className="icon-button top-icon" onClick={() => setActivityOpen((value) => !value)} aria-label="Open version logs" aria-pressed={activityOpen} title="Version logs">
              <Icon name="history" />
            </button>
            <button className="icon-button top-icon" onClick={() => setReviewOpen((value) => !value)} aria-label="Open code review discussions" aria-pressed={reviewOpen} title="Code review">
              <Icon name="review" />
            </button>
            <button className="icon-button top-icon" onClick={() => setChatOpen((value) => !value)} aria-label="Open group chat" aria-pressed={chatOpen} title="Group chat">
              <Icon name="chat" />
            </button>
            <button className="icon-button top-icon" disabled={isReadOnly} onClick={() => importInput.current?.click()} aria-label="Open text file" title="Open text file">
              <Icon name="edit" />
            </button>
            <button className="icon-button top-icon" onClick={() => void copyDocument()} aria-label="Copy code" title="Copy code">
              <Icon name="copy" />
            </button>
            <button className="icon-button top-icon" onClick={exportDocument} aria-label="Download code" title="Download code (Ctrl+S)">
              <Icon name="download" />
            </button>
          </div>
          <button className="new-room-header" onClick={createNewRoom} aria-label="Create new room" title="Create a new room">
            <Icon name="new" />
            <span>New room</span>
          </button>
          <button className="share-button" onClick={() => setShareOpen(true)}>
            <Icon name="share" />
            <span>Share</span>
          </button>
          <button className="icon-button top-icon" onClick={() => setPublishOpen((value) => !value)} aria-label="Publish code and Git integration" aria-pressed={publishOpen} title="Publish code">
            <Icon name="publish" />
          </button>
          <button
            className="icon-button top-icon"
            onClick={() => {
              const next = dark ? "light" : "dark";
              setAppTheme(next);
              localStorage.setItem("sharecode:theme", next);
            }}
            aria-label={`Use ${dark ? "light" : "dark"} theme`}
          >
            <Icon name={dark ? "sun" : "moon"} />
          </button>
          <button className="icon-button top-icon" onClick={() => setSecurityOpen(true)} aria-label="Privacy settings">
            <Icon name="settings" />
          </button>
        </div>
      </header>

      {announcement?.text && (
        <aside className="room-announcement" role="status">
          <span className="room-announcement-mark"><Icon name="globe" /></span>
          <span><strong>{announcement.author}</strong> · {announcement.text}</span>
          {session.owner && <button className="text-button" onClick={() => session.meta.delete("announcement")}>Dismiss for everyone</button>}
        </aside>
      )}

      <input
        ref={importInput}
        type="file"
        hidden
        onChange={(event) => {
          void importDocument(event.target.files?.[0]);
          event.target.value = "";
        }}
      />

      <div
        className="workspace"
        onDragEnter={(event) => {
          if (event.dataTransfer.types.includes("Files")) setDragActive(true);
        }}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes("Files")) event.preventDefault();
        }}
        onDragLeave={(event) => {
          if (
            !event.relatedTarget ||
            !event.currentTarget.contains(event.relatedTarget as Node)
          ) {
            setDragActive(false);
          }
        }}
        onDrop={(event) => {
          event.preventDefault();
          setDragActive(false);
          if (!isReadOnly && event.dataTransfer.items.length) {
            void droppedProjectFiles(event.dataTransfer.items).then(importProjectFiles);
          }
        }}
      >
        {activeWorkspacePanel && activeWorkspacePanel !== "runner" && (
          <button
            className="files-scrim"
            aria-label={`Close ${activeWorkspacePanel} panel`}
            onClick={() => setActiveWorkspacePanel(undefined)}
          />
        )}
        <ProjectPanel
          open={projectOpen}
          files={[...session.codeFileMeta.entries()]}
          activeId={activeFileId}
          manifest={manifest}
          totalSize={totalProjectSize}
          readOnly={isReadOnly || Boolean(importProgress)}
          warnings={projectWarnings}
          otherTabs={otherTabs}
          onClose={() => setProjectOpen(false)}
          onSelect={setActiveFileId}
          onCreate={createProjectFile}
          onRename={renameProjectFile}
          onDuplicate={duplicateProjectFile}
          onDelete={deleteProjectFile}
          onImportFiles={(files) => void importProjectFiles(files)}
          onImportZip={(file) => void importZip(file)}
          onDownloadZip={() => void downloadProjectZip(
            materializeProject(session.codeFiles, session.codeFileMeta),
            manifest,
          )}
          onManifestChange={(value) => session.meta.set("projectManifest", value)}
          onSendToTab={() => {
            const content = session.codeFiles.get(activeFileId);
            const metadata = session.codeFileMeta.get(activeFileId);
            if (!content || !metadata) return;
            session.tabs.sendSnippet(metadata.name, metadata.language, content.toString());
            showToast(`Sent ${metadata.name} to ${otherTabs} other ${otherTabs === 1 ? "tab" : "tabs"}`);
          }}
        />
        <FilesPanel
          open={filesOpen}
          files={sharedFiles}
          localFiles={localFiles}
          transfers={transfers}
          onlinePeerIds={new Set(presences.map((presence) => presence.peerId))}
          currentPeerId={session.mesh.peerId}
          readOnly={isReadOnly}
          onUpload={(files) => void uploadFiles(files)}
          onDownload={(file) => void downloadFile(file)}
          onPreview={(file) => void previewSharedFile(file)}
          onShare={(file) => void shareFileInvite(file)}
          onCancelTransfer={(transfer) => void cancelTransfer(transfer.id)}
          transferLimitMbps={transferLimitMbps}
          onTransferLimitChange={(limit) => {
            setTransferLimitMbps(limit);
            localStorage.setItem("sharecode:transfer-limit-mbps", String(limit));
          }}
          onSetTransferPriority={setTransferPriority}
          onRemove={(file) => {
            if (isReadOnly) return;
            session.files.delete(file.id);
            fileSources.current.delete(file.id);
            setLocalFiles((current) => {
              const next = new Set(current);
              next.delete(file.id);
              return next;
            });
            void deleteFile(session.roomId, file.id);
            showToast(`${file.name} removed from the room`);
          }}
          onClearTransfers={() => setTransfers([])}
          onClose={() => setFilesOpen(false)}
        />
        <main className="editor-shell">
          <CodeFileTabs
            files={[...session.codeFileMeta.entries()]}
            activeId={activeFileId}
            readOnly={isReadOnly || Boolean(importProgress)}
            onSelect={(id) => {
              if (!importProgress) setActiveFileId(id);
            }}
            onAdd={() => {
              createProjectFile();
            }}
            onRemove={deleteProjectFile}
            activePeerNames={activePeerNames}
          />
          <div className="editor-toolbar">
            <button className={`mobile-files ${projectOpen ? "active" : ""}`} aria-pressed={projectOpen} onClick={() => setProjectOpen((value) => !value)}>
              <Icon name="menu" />
              Project
            </button>
            <button className="mobile-import" disabled={isReadOnly || Boolean(importProgress)} onClick={() => importInput.current?.click()}>
              <Icon name="upload" />
              Import
            </button>
            <LanguagePicker
              value={language}
              languages={languages}
              disabled={isReadOnly || Boolean(importProgress)}
              onChange={(value) => {
                const metadata = activeMeta
                  || { name: "untitled", language: "text", createdBy: localName, createdAt: Date.now() };
                session.codeFileMeta.set(activeFileId, {
                  ...metadata,
                  name: filenameForLanguage(metadata.name, value),
                  language: value,
                });
              }}
            />
            <span className="toolbar-separator" />
            <span className="privacy-state">
              <Icon name={isReadOnly ? "eye" : session.locked ? "lock" : "shield"} />
              {isReadOnly ? "Read-only invite" : session.locked ? "Password protected" : "WebRTC encrypted"}
            </span>
            <div className="mobile-editor-actions">
              <button className={filesOpen ? "active" : ""} onClick={() => setFilesOpen(true)} aria-label="Share files" aria-pressed={filesOpen}><Icon name="attachment" /></button>
              <button className={runnerOpen ? "active" : ""} onClick={() => setRunnerOpen((value) => !value)} aria-label="Run code" aria-pressed={runnerOpen}><Icon name="play" /></button>
              <button className={activityOpen ? "active" : ""} onClick={() => setActivityOpen(true)} aria-label="Version logs" aria-pressed={activityOpen}><Icon name="history" /></button>
              <button className={reviewOpen ? "active" : ""} onClick={() => setReviewOpen(true)} aria-label="Code review" aria-pressed={reviewOpen}><Icon name="review" /></button>
              <button onClick={openCall} aria-label="Room call"><Icon name="video" /></button>
              <button className={publishOpen ? "active" : ""} onClick={() => setPublishOpen(true)} aria-label="Publish code" aria-pressed={publishOpen}><Icon name="publish" /></button>
              <button className={workbenchOpen ? "active" : ""} onClick={() => setWorkbenchOpen((value) => !value)} aria-label="Developer workbench" aria-pressed={workbenchOpen}><Icon name="braces" /></button>
            </div>
            <span className="toolbar-spacer" />
            <button className="toolbar-action" disabled={isReadOnly || Boolean(importProgress)} onClick={() => importInput.current?.click()} title="Import a code or text file into the collaborative editor">
              <Icon name="upload" /> Import code
            </button>
            <button className={`toolbar-action ${workbenchOpen ? "active" : ""}`} aria-pressed={workbenchOpen} onClick={() => setWorkbenchOpen((value) => !value)} title="Analyze, format and safely preview">
              <Icon name="braces" /> Workbench
            </button>
            <button className="toolbar-action" onClick={clearDocument} disabled={!activeText?.length || Boolean(importProgress)} title="Clear editor">
              <Icon name="trash" /> Clear
            </button>
          </div>
          <CodeEditor
            text={activeText!}
            language={language}
            dark={dark}
            fontSize={fontSize}
            lineWrap={lineWrap}
            themeMode={editorTheme}
            tabSize={tabSize}
            keyBinding={keyBinding}
            minimap={minimap}
            readOnly={isReadOnly}
            largeDocument={(activeText?.length || 0) > LARGE_DOCUMENT_THRESHOLD}
            logs={session.logs}
            fileId={activeFileId}
            fileName={name}
            peerId={session.mesh.peerId}
            author={localName}
            authorColor={localColor}
            remoteSelections={remoteSelections}
            onSelectionChange={announceCursor}
            followPeerId={followPeerId}
          />
          {importProgress && (
            <div className="import-progress" role="status" aria-live="polite">
              <div>
                <strong>
                  {importProgress.phase === "reading" && "Importing "}
                  {importProgress.phase === "syncing" && "Syncing "}
                  {importProgress.phase === "verifying" && "Verifying "}
                  {importProgress.phase === "saving" && "Saving "}
                  {importProgress.name}
                </strong>
                <span>
                  {importProgress.percent}% · {(importProgress.bytes / 1024 / 1024).toFixed(1)} MB ·{" "}
                  {importProgress.lines.toLocaleString()} lines
                </span>
              </div>
              <progress max="100" value={importProgress.percent} />
              {importProgress.phase === "reading" && (
                <button className="text-button danger-text" onClick={() => { importCancelled.current = true; }}>Cancel</button>
              )}
            </div>
          )}
          <Suspense fallback={runnerOpen ? <div className="panel-loading" role="status">Loading code runner…</div> : null}>
            <RunnerPanel
              open={runnerOpen}
              language={language}
              result={session.runner.get("result") as RunResult | undefined}
              onRun={(stdin) => void runCode(stdin)}
              onClose={() => setRunnerOpen(false)}
            />
          </Suspense>
          <footer className="editor-statusbar">
            <span className={`network-state ${online ? "online" : "offline"}`}>
              <span />
              {online ? "Ready for peers" : "Offline editing"}
            </span>
            <span>{stats.lines} {stats.lines === 1 ? "line" : "lines"}</span>
            <span>{stats.words} {stats.words === 1 ? "word" : "words"}</span>
            <span>{stats.characters} characters</span>
            <span>{(totalProjectSize / 1024 / 1024).toFixed(2)} MB project</span>
            <span className="status-spacer" />
            <span>{recovery ? "Saved locally" : "Ephemeral"}</span>
            {otherTabs > 0 && <span>{saveLeader ? "Primary save tab" : "Synced tab"}</span>}
          </footer>
        </main>
        {activeProjectFile && (
          <Suspense fallback={workbenchOpen ? <div className="panel-loading" role="status">Loading workbench…</div> : null}>
            <WorkbenchPanel
              open={workbenchOpen}
              files={projectFiles}
              activeFile={activeProjectFile}
              report={analysisReport}
              analyzing={analyzing}
              onAnalyze={() => void runAnalysis()}
              onFormat={() => void formatActiveFile()}
              onApplyText={(value) => {
                if (isReadOnly || !activeText) return;
                session.doc.transact(() => {
                  if (activeText.length) activeText.delete(0, activeText.length);
                  if (value) activeText.insert(0, value);
                }, "utility");
              }}
              onClose={() => setWorkbenchOpen(false)}
            />
          </Suspense>
        )}
        <ChatPanel
          open={chatOpen}
          messages={session.messages.toArray()}
          peers={allPresence}
          localPeerId={session.mesh.peerId}
          onSend={sendChatMessage}
          onClose={() => setChatOpen(false)}
        />
        <ActivityPanel
          open={activityOpen}
          logs={session.logs.toArray()}
          onClose={() => setActivityOpen(false)}
          onClear={() => {
            if (window.confirm("Clear the shared version log for every peer?")) {
              session.logs.delete(0, session.logs.length);
            }
          }}
        />
        <ReviewPanel
          open={reviewOpen}
          entries={session.reviews.toArray()}
          peers={allPresence}
          onClose={() => setReviewOpen(false)}
          onAdd={(body, kind, lineNumber, parent) => {
            const threadId = parent?.threadId || crypto.randomUUID();
            session.reviews.push([{
              id: crypto.randomUUID(),
              threadId,
              parentId: parent?.id,
              kind,
              author: localName,
              peerId: session.mesh.peerId,
              body,
              line: lineNumber,
              createdAt: Date.now(),
            }]);
          }}
          onReact={(target, emoji) => session.reviews.push([{
            id: crypto.randomUUID(),
            threadId: target.threadId,
            parentId: target.id,
            kind: "reaction",
            author: localName,
            peerId: session.mesh.peerId,
            body: emoji,
            createdAt: Date.now(),
          }])}
        />
        <PublishPanel
          open={publishOpen}
          files={(publishOpen ? [...session.codeFiles.entries()] : []).map(([id, content]) => ({
            name: session.codeFileMeta.get(id)?.name || `${id}.txt`,
            content: content.toString(),
          }))}
          description={session.description.toString()}
          visibility={(session.meta.get("visibility") as "public" | "unlisted" | "private") || "private"}
          source={session.meta.get("source") as { url: string; branch: string; commit: string } | undefined}
          onClose={() => setPublishOpen(false)}
          onDescriptionChange={(value) => {
            session.doc.transact(() => {
              if (session.description.length) session.description.delete(0, session.description.length);
              if (value) session.description.insert(0, value);
            });
          }}
          onVisibilityChange={(value) => session.meta.set("visibility", value)}
          onSourceChange={(source) => session.meta.set("source", source)}
          onImport={(incoming) => {
            let first = "";
            session.doc.transact(() => {
              for (const file of incoming) {
                const id = crypto.randomUUID();
                const content = new Y.Text();
                content.insert(0, file.content);
                session.codeFiles.set(id, content);
                session.codeFileMeta.set(id, {
                  name: file.name,
                  language: languageFromFilename(file.name),
                  createdBy: localName,
                  createdAt: Date.now(),
                });
                if (!first) first = id;
              }
            });
            if (first) setActiveFileId(first);
            showToast(`${incoming.length} repository files imported`);
          }}
        />
        {dragActive && (
          <div className="drop-overlay">
            <span><Icon name="upload" /></span>
            <strong>Drop files to share</strong>
            <small>Any file type, up to 10 GB each</small>
          </div>
        )}
      </div>

      <nav className="mobile-nav" aria-label="Room actions">
        <button className={projectOpen ? "active" : ""} aria-pressed={projectOpen} onClick={() => setProjectOpen((value) => !value)}><Icon name="folder" /><span>Project</span></button>
        <button className={chatOpen ? "active" : ""} aria-pressed={chatOpen} onClick={() => setChatOpen((value) => !value)}><Icon name="chat" /><span>Chat</span></button>
        <button className="mobile-share" onClick={() => setShareOpen(true)}><Icon name="share" /><span>Share</span></button>
        <button onClick={exportDocument}><Icon name="download" /><span>Save</span></button>
        <button onClick={() => setSecurityOpen(true)}><Icon name="settings" /><span>Settings</span></button>
        <button className={filesOpen ? "active" : ""} aria-pressed={filesOpen} onClick={() => setFilesOpen((value) => !value)}><Icon name="attachment" /><span>Files</span></button>
      </nav>

      <CallPanel
        open={callOpen}
        localStream={localStream}
        remoteStreams={remoteStreams}
        peers={allPresence}
        mode={callMode}
        muted={muted}
        cameraOff={cameraOff}
        screenSharing={screenSharing}
        sharingPeerIds={sharingPeerIds}
        error={callError}
        onStart={(mode) => void startCall(mode)}
        onToggleMute={() => {
          const next = !muted;
          localStream?.getAudioTracks().forEach((track) => { track.enabled = !next; });
          setMuted(next);
        }}
        onToggleCamera={() => {
          const next = !cameraOff;
          cameraStream.current?.getVideoTracks().forEach((track) => { track.enabled = !next; });
          setCameraOff(next);
        }}
        onToggleScreenShare={() => void (screenSharing ? stopScreenShare() : startScreenShare())}
        onCopyLink={() => {
          void navigator.clipboard.writeText(roomUrl(session.roomId))
            .then(() => showToast("Room link copied"))
            .catch(() => showToast("Could not copy the room link. Copy it from Share instead."));
        }}
        onLeave={leaveCall}
        onClose={() => setCallOpen(false)}
      />

      <ShareDialog
        open={shareOpen}
        onClose={() => setShareOpen(false)}
        roomUrl={roomUrl(session.roomId)}
        inviteLink={inviteLink}
        answer={answerToken}
        joining={Boolean(boot?.inviteToken)}
        busy={shareBusy}
        error={shareError}
        peerCount={peerCount}
        peers={allPresence}
        activity={peerActivity}
        accessRequests={editAccessRequests}
        editAccessRequestPending={editAccessRequestPending}
        peerPolicies={peerPolicies}
        currentAccess={accessMode}
        canManagePeers={!isReadOnly}
        roomLocked={session.locked}
        onCreateInvite={(access, invitePassword) => void createInvite(access, invitePassword)}
        onResetInvite={() => {
          if (inviteLink) void session.mesh.revokeInvite(inviteLink).catch(() => undefined);
          setInviteLink("");
          setShareError("");
        }}
        onChangePeerAccess={(peerId, nextAccess, expiresAt) => {
          setPeerPolicies((current) => new Map(current).set(peerId, nextAccess));
          void session.mesh.sendTo(peerId, {
            type: "access-change",
            target: peerId,
            access: nextAccess,
            ...(expiresAt ? { expiresAt } : {}),
          }).catch((error) => showToast(error instanceof Error ? error.message : "Could not update peer access."));
        }}
        onRequestEditAccess={() => void requestEditAccess()}
        onDecideEditAccessRequest={(request, approved) => void decideEditAccessRequest(request, approved)}
        onJoin={() => void joinInvite()}
      />

      <Dialog
        open={connectionLogsOpen}
        title="Connection logs"
        description={`Automatic discovery for room ${session.roomId}. Restarting re-reads the room's current browsers and signaling records.`}
        onClose={() => setConnectionLogsOpen(false)}
        wide
      >
        <div className="dialog-body connection-log-dialog">
          <div className="connection-log-toolbar">
            <span className={`connection-summary ${connectionStatus === "Connected" ? "connected" : ""}`}>
              <span className="status-dot" />
              {connectionStatus === "Offline"
                ? "Offline · editing locally"
                : peerCount
                ? `${peerCount} connected ${peerCount === 1 ? "route" : "routes"}`
                : "Waiting for peer routes"}
            </span>
            <div className="connection-log-actions">
              <button className="secondary-button" onClick={() => void copyConnectionDiagnostics()}>
                Copy diagnostics
              </button>
              <button className="primary-button" onClick={() => void restartConnection()} disabled={connectionRestarting}>
                <Icon name="refresh" />
                {connectionRestarting ? "Restarting…" : "Restart connection"}
              </button>
            </div>
          </div>
          <div className="connection-log-list" role="log" aria-live="polite" aria-label="Connection activity">
            {!connectionLogs.length && <p className="empty-state">No connection activity has been recorded yet.</p>}
            {connectionLogs.map((entry) => (
              <article className={`connection-log-entry ${entry.level}`} key={entry.id}>
                <span className="connection-log-marker" aria-hidden="true" />
                <div>
                  <p>{entry.message}</p>
                  <time dateTime={new Date(entry.timestamp).toISOString()}>
                    {new Date(entry.timestamp).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" })}
                  </time>
                </div>
              </article>
            ))}
          </div>
        </div>
      </Dialog>

      <Dialog
        open={onboardingOpen}
        closeable={false}
        title={boot?.inviteToken ? "You’ve been invited" : "Welcome to p2p-share"}
        description={
          boot?.inviteToken
            ? "Choose the name your peers will see before joining the room."
            : "Choose a display name for collaboration and group chat."
        }
      >
        <div className="dialog-body stack onboarding">
          <div className="onboarding-visual">
            <span><Icon name="users" /></span>
            <div><strong>Live, private collaboration</strong><small>Your name stays in this browser session.</small></div>
          </div>
          <div className="field-group">
            <label htmlFor="onboarding-name">Your display name</label>
            <div className="name-field">
              <input
                id="onboarding-name"
                autoFocus
                maxLength={32}
                value={nameDraft}
                onChange={(event) => setNameDraft(event.target.value)}
                onKeyDown={(event) => event.key === "Enter" && completeOnboarding()}
                placeholder="Enter your name"
              />
              <button
                type="button"
                className="random-name-button"
                title="Fill in a random object name"
                onClick={() => {
                  setNameDraft(randomObjectName());
                  setOnboardingError("");
                }}
              >
                <Icon name="refresh" />
                <span>Use random</span>
              </button>
            </div>
          </div>
          <button className="primary-button" onClick={completeOnboarding}>
            <Icon name={boot?.inviteToken ? "users" : "chevron"} />
            {boot?.inviteToken ? "Continue to invitation" : "Enter workspace"}
          </button>
          {onboardingError && <p className="form-error" role="alert">{onboardingError}</p>}
        </div>
      </Dialog>

      <Dialog
        open={securityOpen}
        onClose={() => setSecurityOpen(false)}
        title="Settings & privacy"
        description="Personalize the editor and control what this browser stores."
      >
        <div className="dialog-body stack">
          <div className="settings-section">
            <span className="section-label">Appearance</span>
            <div className="appearance-grid">
              <fieldset className="appearance-group">
                <legend>Workspace mode</legend>
                <div className="theme-options" role="radiogroup" aria-label="Workspace mode">
                  {(["light", "dark"] as const).map((theme) => (
                    <button
                      type="button"
                      role="radio"
                      aria-checked={appTheme === theme}
                      className={`theme-option ${appTheme === theme ? "selected" : ""}`}
                      key={theme}
                      onClick={() => setAppTheme(theme)}
                    >
                      <Icon name={theme === "light" ? "sun" : "moon"} />
                      <span>{theme === "light" ? "Light" : "Dark"}</span>
                    </button>
                  ))}
                </div>
              </fieldset>
              <fieldset className="appearance-group">
                <legend>Button colour</legend>
                <div className="accent-options" role="radiogroup" aria-label="Button colour theme">
                  {ACCENT_THEMES.map((accent) => (
                    <button
                      type="button"
                      role="radio"
                      aria-label={`${accent} buttons`}
                      aria-checked={accentTheme === accent}
                      className={`accent-option ${accentTheme === accent ? "selected" : ""}`}
                      data-colour={accent}
                      key={accent}
                      onClick={() => setAccentTheme(accent)}
                    >
                      <span />
                    </button>
                  ))}
                </div>
              </fieldset>
            </div>
          </div>
          <div className="divider"><span>editor</span></div>
          <div className="settings-section">
            <span className="section-label">Your experience</span>
            <div className="field-group">
              <label htmlFor="display-name">Display name</label>
              <input
                id="display-name"
                maxLength={32}
                value={nameDraft}
                onChange={(event) => setNameDraft(event.target.value)}
              />
            </div>
            <div className="preference-grid">
              <div className="field-group">
                <label htmlFor="font-size">Editor text</label>
                <select
                  id="font-size"
                  value={fontSize}
                  onChange={(event) => setFontSize(Number(event.target.value))}
                >
                  <option value="12">Small</option>
                  <option value="14">Medium</option>
                  <option value="16">Large</option>
                  <option value="18">Extra large</option>
                  <option value="20">Maximum</option>
                </select>
              </div>
              <div className="setting-row compact">
                <div>
                  <strong>Wrap long lines</strong>
                  <span>Fit code to narrow screens.</span>
                </div>
                <button
                  className={`toggle ${lineWrap ? "on" : ""}`}
                  role="switch"
                  aria-checked={lineWrap}
                  onClick={() => setLineWrap((value) => !value)}
                >
                  <span />
                </button>
              </div>
              <div className="field-group">
                <label htmlFor="editor-theme">Editor theme</label>
                <select id="editor-theme" value={editorTheme} onChange={(event) => setEditorTheme(event.target.value as typeof editorTheme)}>
                  <option value="dark">Dark</option>
                  <option value="light">Light</option>
                  <option value="contrast">High contrast</option>
                  <option value="midnight">Midnight blue</option>
                  <option value="forest">Forest</option>
                  <option value="solarized">Solarized light</option>
                </select>
              </div>
              <div className="field-group">
                <label htmlFor="tab-size">Tab size</label>
                <select id="tab-size" value={tabSize} onChange={(event) => setTabSize(Number(event.target.value))}>
                  <option value="2">2 spaces</option>
                  <option value="4">4 spaces</option>
                  <option value="8">8 spaces</option>
                </select>
              </div>
              <div className="field-group">
                <label htmlFor="keybinding">Keybindings</label>
                <select id="keybinding" value={keyBinding} onChange={(event) => setKeyBinding(event.target.value as typeof keyBinding)}>
                  <option value="standard">Standard</option>
                  <option value="vim">Vim</option>
                  <option value="emacs">Emacs</option>
                </select>
              </div>
              <div className="setting-row compact">
                <div><strong>Editor minimap</strong><span>Hide automatically for very large files.</span></div>
                <button className={`toggle ${minimap ? "on" : ""}`} role="switch" aria-checked={minimap} onClick={() => setMinimap((value) => !value)}><span /></button>
              </div>
            </div>
          </div>
          <div className="divider"><span>privacy</span></div>
          <div className="setting-row">
            <div>
              <strong>Local recovery</strong>
              <span>Restore this document and its cached files from the same browser.</span>
            </div>
            <button
              className={`toggle ${recovery ? "on" : ""}`}
              role="switch"
              aria-checked={recovery}
              onClick={() => void toggleRecovery()}
            >
              <span />
            </button>
          </div>
          <div className="callout">
            <Icon name="shield" />
            <div>
              <strong>No server copy</strong>
              <span>
                Session data stays in open peers and, when enabled, this browser’s IndexedDB.
              </span>
            </div>
          </div>
          {session.locked ? (
            <>
              <div className="locked-summary"><Icon name="lock" /><span>This room is password protected with AES-256-GCM.</span></div>
              <button className="secondary-button danger-text" onClick={() => void removePassword()}>
                Remove password
              </button>
            </>
          ) : (
            <>
              <div className="field-group">
                <label htmlFor="new-password">New room password</label>
                <input
                  id="new-password"
                  type="password"
                  minLength={8}
                  placeholder="At least 8 characters"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                />
              </div>
              <div className="field-group">
                <label htmlFor="confirm-password">Confirm password</label>
                <input
                  id="confirm-password"
                  type="password"
                  value={passwordConfirm}
                  onChange={(event) => setPasswordConfirm(event.target.value)}
                />
              </div>
              <button className="primary-button" onClick={() => void applyPassword()}>
                <Icon name="lock" /> Protect room
              </button>
            </>
          )}
          <button
            className="text-button danger-text"
            onClick={async () => {
              await deleteRoom(session.roomId);
              showToast("Local room data cleared");
              setSecurityOpen(false);
            }}
          >
            Clear this room from browser storage
          </button>
          <div className="dialog-actions">
            {installPrompt && (
              <button
                className="secondary-button"
                onClick={async () => {
                  await installPrompt.prompt();
                  const choice = await installPrompt.userChoice;
                  if (choice.outcome === "accepted") {
                    setInstallPrompt(undefined);
                    showToast("p2p-share installed");
                  }
                }}
              >
                <Icon name="install" /> Install app
              </button>
            )}
            <button className="primary-button" onClick={savePreferences}>
              Save settings
            </button>
          </div>
          {securityError && <p className="form-error" role="alert">{securityError}</p>}
        </div>
      </Dialog>

      <CommandPalette open={commandOpen} commands={commands} onClose={() => setCommandOpen(false)} />
      <FilePreviewDialog
        file={previewFile?.file}
        blob={previewFile?.blob}
        onClose={() => setPreviewFile(undefined)}
        onDownload={() => {
          if (!previewFile) return;
          const url = URL.createObjectURL(previewFile.blob);
          const anchor = document.createElement("a");
          anchor.href = url;
          anchor.download = previewFile.file.name;
          anchor.click();
          window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
        }}
      />
      {toast && <div className="toast" role="status">{toast}</div>}
    </div>
  );
}

async function sendFile(
  session: Session,
  fileId: string,
  transferId: string,
  target: string,
  setTransfers: React.Dispatch<React.SetStateAction<Transfer[]>>,
  source?: Blob,
  isCancelled?: () => boolean,
  transferKeys?: Map<string, CryptoKey>,
  resumeFrom = 0,
  resumeChunkSize?: number,
  bandwidthLimitMbps = 0,
) {
  const file = source || await getFile(session.roomId, fileId);
  const meta = session.files.get(fileId);
  if (!file || !meta) {
    await session.mesh.send({ type: "file-error", target, transferId, message: "File is not available." });
    return;
  }
  const sizeError = sharedFileSizeError(file.size);
  if (sizeError || meta.size !== file.size) {
    const message = sizeError || "The shared file no longer matches its advertised size.";
    await session.mesh.send({ type: "file-error", target, transferId, message });
    return;
  }
  setTransfers((current) => [
    ...current.filter((item) => item.id !== transferId),
    {
      id: transferId,
      fileId,
      name: meta.name,
      direction: "send",
      transferred: Math.min(file.size, resumeFrom * (session.mesh.recommendedFileChunkSize(target) || FILE_CHUNK_SIZE)),
      total: file.size,
      status: "running",
      startedAt: Date.now(),
      phase: "negotiating",
      peerId: target,
    },
  ]);
  try {
    const ensureActive = () => {
      if (isCancelled?.()) throw new DOMException("Transfer cancelled.", "AbortError");
    };
    const startedAt = Date.now();
    const rateStartedAt = performance.now();
    let sentBytes = 0;
    const transferKey = transferKeys?.get(transferId) || await createTransferKey();
    transferKeys?.set(transferId, transferKey);
    const chunkSize = resumeChunkSize || session.mesh.recommendedFileChunkSize(target) || FILE_CHUNK_SIZE;
    const totalChunks = Math.ceil(file.size / chunkSize);
    await session.mesh.sendTo(target, {
      type: "file-start",
      target,
      transferId,
      protocol: 2,
      key: await exportTransferKey(transferKey),
      chunkSize,
      totalChunks,
    });
    const chunkDigests: string[] = [];
    let offset = 0;
    let index = 0;
    let lastProgressAt = 0;
    type PreparedChunk = {
      bytes: Uint8Array;
      index: number;
      offset: number;
      hash: string;
      encrypted: Awaited<ReturnType<typeof encryptTransferChunk>>;
    };
    const pending: Array<Promise<PreparedChunk>> = [];
    const sendPrepared = async (item: PreparedChunk) => {
      ensureActive();
      chunkDigests.push(item.hash);
      await session.mesh.sendBinaryTo(target, {
        type: "file-chunk-v2",
        target,
        transferId,
        index: item.index,
        offset: item.offset,
        iv: item.encrypted.iv,
        hash: item.hash,
        startedAt,
      }, item.encrypted.payload);
      ensureActive();
      sentBytes += item.bytes.length;
      if (bandwidthLimitMbps > 0) {
        const targetElapsedMs = sentBytes / (bandwidthLimitMbps * 125_000) * 1_000;
        const waitMs = targetElapsedMs - (performance.now() - rateStartedAt);
        if (waitMs > 0) await new Promise((resolve) => window.setTimeout(resolve, waitMs));
      }
      const transferred = item.offset + item.bytes.length;
      const now = Date.now();
      if (
        now - lastProgressAt >= PROGRESS_UPDATE_INTERVAL_MS
        || transferred === file.size
      ) {
        const elapsed = Math.max(0.25, (now - startedAt) / 1000);
        updateTransfer(setTransfers, transferId, {
          transferred,
          bytesPerSecond: transferred / elapsed,
          phase: "transferring",
        });
        lastProgressAt = now;
      }
    };
    // Keep a bounded crypto/read-ahead queue. The oldest prepared chunk is
    // always sent first, preserving SCTP ordering while overlapping file reads
    // and WebCrypto with network backpressure.
    const chunks = streamBlobChunks(file, chunkSize)[Symbol.asyncIterator]();
    let nextChunk = chunks.next();
    while (true) {
      const result = await nextChunk;
      if (result.done) break;
      nextChunk = chunks.next();
      const bytes = result.value;
      const item = { bytes, index, offset };
      if (index < resumeFrom) {
        chunkDigests.push(await chunkDigest(bytes));
        offset += bytes.length;
        index += 1;
        continue;
      }
      pending.push(Promise.all([
        chunkDigest(bytes),
        encryptTransferChunk(bytes, transferKey, transferId, index),
      ]).then(([hash, encrypted]) => ({ ...item, hash, encrypted })));
      offset += bytes.length;
      index += 1;
      if (pending.length >= TRANSFER_CRYPTO_PIPELINE) {
        await sendPrepared(await pending.shift()!);
      }
    }
    while (pending.length) await sendPrepared(await pending.shift()!);
    ensureActive();
    await session.mesh.sendTo(target, {
      type: "file-end-v2",
      target,
      transferId,
      totalChunks,
      digest: await transferDigest(chunkDigests),
    });
    updateTransfer(setTransfers, transferId, {
      transferred: file.size,
      phase: "verifying",
    });
    window.setTimeout(() => {
      setTransfers((current) => current.map((transfer) => (
        transfer.id === transferId && transfer.status === "running"
          ? { ...transfer, status: "failed", error: "The receiver did not acknowledge the verified file." }
          : transfer
      )));
    }, 45_000);
  } catch (error) {
    const message = error instanceof Error ? error.message : "The file transfer failed.";
    updateTransfer(setTransfers, transferId, { status: "failed", error: message });
    if (!isCancelled?.()) {
      await session.mesh.sendTo(target, { type: "file-error", target, transferId, message }).catch(() => undefined);
    }
    throw error;
  }
}

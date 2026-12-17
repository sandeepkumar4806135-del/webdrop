"use client";

import {
  useState,
  useEffect,
  useRef,
  type ChangeEvent,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import QRCode from "qrcode";
import jsQR from "jsqr";
import {
  sanitizeFileName,
  fileRisk,
  formatBytes,
  type FileRisk,
} from "../lib/safety";
import {
  PROTOCOL_VERSION,
  MAX_CHAT_CHARS,
  MAX_FILES_PER_OFFER,
  OFFER_TIMEOUT_MS,
  parseControlMessage,
  createReceiveGuard,
  type ControlMessage,
  type OfferFile,
} from "../lib/protocol";
import { computeVerificationCode } from "../lib/verify";
import {
  createFolderReceiver,
  pickSaveFolder,
  supportsFolderSave,
  type FolderReceiver,
} from "../lib/diskSink";

type Screen = "start" | "sending" | "receiving" | "connected";

type SignalMessage =
  | { type: "offer" | "answer"; sdp: RTCSessionDescriptionInit }
  | { type: "ice-candidate"; candidate: RTCIceCandidateInit };

type IncomingFileMeta = { name: string; size: number; mime: string };

const formatSpeedEta = (
  bytesPerSec: number,
  bytesRemaining: number,
): string => {
  if (bytesPerSec <= 0) return "";
  let speed: string;
  if (bytesPerSec >= 1024 * 1024) {
    speed = (bytesPerSec / (1024 * 1024)).toFixed(1) + " MB/s";
  } else if (bytesPerSec >= 1024) {
    speed = (bytesPerSec / 1024).toFixed(1) + " KB/s";
  } else {
    speed = Math.round(bytesPerSec) + " B/s";
  }
  const etaSec = Math.max(0, Math.ceil(bytesRemaining / bytesPerSec));
  const eta =
    etaSec >= 60
      ? Math.floor(etaSec / 60) + "m " + (etaSec % 60) + "s"
      : etaSec + "s";
  return speed + " ~" + eta + " remaining";
};

const POLL_INTERVAL_MS = 1200;
// Heartbeat cadence and dead-peer threshold: a ping every 5s; 3 missed pings
// (>=15s of total silence from the peer) counts as a genuine disconnect.
const HEARTBEAT_INTERVAL_MS = 5000;
const HEARTBEAT_TIMEOUT_MS = 15000;
// If the other device doesn't say "hello" (protocol v2) within this time after
// the channel opens, it is probably running an older version of WebDrop.
const HELLO_TIMEOUT_MS = 5000;
const MAX_MESSAGES = 200;

// "482913" -> "482 913" (display only; the QR code and the API use plain digits).
const formatCode = (c: string): string =>
  c.length === 6 ? `${c.slice(0, 3)} ${c.slice(3)}` : c;

// Random id for one offer (24 hex characters).
const makeOfferId = (): string => {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
};

// Only keep ICE server entries that look like real {urls, username?, credential?}.
const isIceServer = (v: unknown): v is RTCIceServer => {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  const urlsOk =
    typeof o.urls === "string" ||
    (Array.isArray(o.urls) && o.urls.every((u) => typeof u === "string"));
  const userOk = o.username === undefined || typeof o.username === "string";
  const credOk = o.credential === undefined || typeof o.credential === "string";
  return urlsOk && userOk && credOk;
};

// What the receiver sees in the "Accept this transfer?" popup.
type IncomingOfferView = {
  id: string;
  files: { name: string; size: number; risk: FileRisk }[];
  totalSize: number;
  hasDanger: boolean;
  hasWarn: boolean;
};

export function WebDropTool() {
  const [screen, setScreen] = useState<Screen>("start");
  // Whether THIS device is the one that originally clicked "Send" (the
  // offer-creator / sending role). Mirrors flowRef as STATE because React's
  // render path can't safely read a ref's .current during render. Controls
  // whether the one-way send controls (text box + Files/Photo/Camera) show.
  const [isSender, setIsSender] = useState(false);
  const [code, setCode] = useState("");
  const [qrDataUrl, setQrDataUrl] = useState("");
  const [statusMessage, setStatusMessage] = useState("");
  const [inputCode, setInputCode] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const [dataChannelOpen, setDataChannelOpen] = useState(false);
  const [messages, setMessages] = useState<string[]>([]);
  const [messageInput, setMessageInput] = useState("");
  const [sendProgress, setSendProgress] = useState(0);
  const [receiveProgress, setReceiveProgress] = useState(0);
  const [sendSpeedText, setSendSpeedText] = useState("");
  const [receiveSpeedText, setReceiveSpeedText] = useState("");
  const [largeFileWarning, setLargeFileWarning] = useState(false);
  const [sendingFileName, setSendingFileName] = useState("");
  // Receiver: every completed file appends its own entry here (bulk sends
  // deliver files one after another), instead of overwriting the last one.
  const [receivedFiles, setReceivedFiles] = useState<
    { id: string; name: string; url: string; clearAt: number; saved?: boolean }[]
  >([]);
  // Sender bulk queue UI: current position ("2 of 5") and a short summary
  // line shown after the whole queue finishes ("5 files sent").
  const [sendQueueLabel, setSendQueueLabel] = useState("");
  const [sendSummary, setSendSummary] = useState("");
  const [sendSummaryClearAt, setSendSummaryClearAt] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [completedSendItems, setCompletedSendItems] = useState<
    { id: string; name: string; clearAt: number }[]
  >([]);
  const [closeRequestState, setCloseRequestState] = useState<
    "idle" | "awaiting-peer" | "incoming" | "declined" | "unavailable"
  >("idle");
  // True only when the OTHER device vanishes mid-session (refresh, tab close,
  // network loss, PWA quit) AFTER the channel was open. We show a plain message
  // and a "Start New Session" button. We never set this during our own
  // intentional mutual-consent close, because that flow already resets cleanly.
  const [unexpectedDisconnect, setUnexpectedDisconnect] = useState(false);
  // Sender: true from the moment files are offered until the whole batch is
  // finished, declined, cancelled or aborted. Disables new selections.
  const [senderBusy, setSenderBusy] = useState(false);
  // Sender: waiting for the other device to press Accept / Decline.
  const [offerWaiting, setOfferWaiting] = useState(false);
  // One short line about the last transfer event (declined, stopped, ...).
  const [transferNotice, setTransferNotice] = useState("");
  // Receiver: the offer currently shown in the Accept / Decline popup.
  const [incomingOffer, setIncomingOffer] = useState<IncomingOfferView | null>(
    null,
  );
  const [trustSender, setTrustSender] = useState(false);
  // Receiver: save accepted files straight to a chosen folder (Chrome/Edge on
  // a computer) instead of keeping them in memory.
  const [saveToFolder, setSaveToFolder] = useState(false);
  const [folderPickMessage, setFolderPickMessage] = useState("");
  // True when the other device didn't send a "hello" (probably an old version).
  const [versionWarning, setVersionWarning] = useState(false);
  // Connection verification: "pending" = a code is shown and waiting for the
  // person to compare it; "confirmed" = they said the codes match;
  // "unavailable" = this browser could not create a code.
  const [verifyStatus, setVerifyStatus] = useState<
    "none" | "pending" | "unavailable" | "confirmed"
  >("none");
  const [verifyCode, setVerifyCode] = useState("");

  const flowRef = useRef<"sending" | "receiving">("sending");
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const peerConnectionRef = useRef<RTCPeerConnection | null>(null);
  const dataChannelRef = useRef<RTCDataChannel | null>(null);
  const codeRef = useRef("");
  const incomingMetaRef = useRef<IncomingFileMeta | null>(null);
  const incomingChunksRef = useRef<ArrayBuffer[]>([]);
  const incomingBytesRef = useRef(0);
  const receivedChunksRef = useRef(0);
  const sendSpeedRef = useRef({ lastUpdate: 0, lastBytes: 0 });
  const receiveSpeedRef = useRef({ lastUpdate: 0, lastBytes: 0 });
  // Bulk send queue: files waiting to be sent, whether the pump is running,
  // and the total in the current batch (for the "2 of 5" label).
  const sendQueueRef = useRef<File[]>([]);
  const sendingActiveRef = useRef(false);
  const sendBatchTotalRef = useRef(0);
  const sendSummaryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const closeRequestTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  // Auto-reset countdown after an UNEXPECTED peer disconnect: the banner shows
  // "Returning to the start screen..." and this timer fires the full
  // handleReset() ~3s later unless the user clicks "Return Now" first.
  const unexpectedResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  // Heartbeat/liveness: interval handle + timestamp of the last message
  // received from the peer (any kind — ping, chat, file, control). In-memory
  // refs only; nothing persists across loads.
  const heartbeatIntervalRef = useRef<ReturnType<typeof setInterval> | null>(
    null,
  );
  const lastPeerMessageAtRef = useRef(0);
  const clearTimersRef = useRef(
    new Map<string, ReturnType<typeof setTimeout>>(),
  );
  // Receiver: object URLs of every received file, revoked on session reset.
  const receivedUrlsRef = useRef<string[]>([]);
  const transferIdRef = useRef(0);
  // Set true right before we intentionally close the peer connection (mutual-
  // consent close or the lightweight closeConnection teardown). The peer-
  // connection state-change handlers check this so they do NOT treat the
  // ensuing "disconnected/failed/closed" as the peer vanishing unexpectedly.
  const intentionalTeardownRef = useRef(false);
  // This device's secret pairing token (kept in memory ONLY: never stored,
  // never put in a URL, never logged). Sent as a header on every API call.
  const tokenRef = useRef("");
  const turnIceServersRef = useRef<RTCIceServer[]>([]);
  const turnReadyRef = useRef<Promise<void>>(Promise.resolve());
  // Guards against starting the WebRTC setup twice.
  const peerSetupStartedRef = useRef(false);
  // Mirrors dataChannelOpen for code that runs inside timers/intervals.
  const channelOpenRef = useRef(false);
  // Sender: the offer waiting for Accept/Decline, the id of the offer that is
  // currently being sent, and a flag that stops an in-flight send loop.
  const pendingOfferRef = useRef<{ id: string; files: File[] } | null>(null);
  const offerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeOfferIdRef = useRef("");
  const sendAbortRef = useRef(false);
  // Receiver: the raw offer shown in the popup, and the guard that checks
  // every byte of an ACCEPTED offer.
  const incomingOfferRawRef = useRef<{ id: string; files: OfferFile[] } | null>(
    null,
  );
  const receiveGuardRef = useRef(createReceiveGuard());
  const helloTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const offerDialogRef = useRef<HTMLDivElement | null>(null);
  const folderReceiverRef = useRef<FolderReceiver | null>(null);
  // Scanner (QR-code receiver) state
  const [scannerOpen, setScannerOpen] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  // True while the browser's camera-permission prompt is pending (between the
  // getUserMedia call and its resolution). Drives the "Requesting camera
  // access..." message so the user knows why nothing is moving yet.
  const [scanRequesting, setScanRequesting] = useState(false);
  const scanVideoRef = useRef<HTMLVideoElement | null>(null);
  const scanCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const scanLoopRef = useRef<number | null>(null);
  const scanStreamRef = useRef<MediaStream | null>(null);
  const scanScannedRef = useRef(false);
  const scanFrameCountRef = useRef(0);

  const ITEM_CLEAR_SECONDS = 60;
  const makeTransferId = () => {
    transferIdRef.current += 1;
    return `item-${Date.now().toString(36)}-${transferIdRef.current}`;
  };
  const clearItemTimer = (id: string) => {
    const t = clearTimersRef.current.get(id);
    if (t !== undefined) {
      clearTimeout(t);
      clearTimersRef.current.delete(id);
    }
  };
  const scheduleClear = (id: string, ms: number, remove: () => void) => {
    clearItemTimer(id);
    const t = setTimeout(() => {
      clearTimersRef.current.delete(id);
      remove();
    }, ms);
    clearTimersRef.current.set(id, t);
  };
  const clearAllPendingClears = () => {
    for (const t of clearTimersRef.current.values()) {
      clearTimeout(t);
    }
    clearTimersRef.current.clear();
  };

  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const stopPeerWait = () => {
    if (closeRequestTimerRef.current !== null) {
      clearTimeout(closeRequestTimerRef.current);
      closeRequestTimerRef.current = null;
    }
  };

  const stopPolling = () => {
    if (pollRef.current !== null) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  };

  // Sends one JSON message to the other device. Returns false if the channel
  // is not open (or the send failed). Best effort only.
  const sendJson = (obj: object): boolean => {
    try {
      const channel = dataChannelRef.current;
      if (channel && channel.readyState === "open") {
        channel.send(JSON.stringify(obj));
        return true;
      }
    } catch {
      // Non-fatal: control messages are best-effort over the data channel.
    }
    return false;
  };

  const sendControl = (kind: string) => {
    sendJson({ type: kind });
  };

  const clearOfferTimer = () => {
    if (offerTimerRef.current !== null) {
      clearTimeout(offerTimerRef.current);
      offerTimerRef.current = null;
    }
  };

  const clearHelloTimer = () => {
    if (helloTimerRef.current !== null) {
      clearTimeout(helloTimerRef.current);
      helloTimerRef.current = null;
    }
  };

  // Sender: abandon whatever is left of the current send queue.
  const stopSendQueue = () => {
    sendQueueRef.current = [];
    sendingActiveRef.current = false;
    sendBatchTotalRef.current = 0;
    activeOfferIdRef.current = "";
    setSenderBusy(false);
    setSendQueueLabel("");
    setSendingFileName("");
    setSendProgress(0);
    setSendSpeedText("");
  };

  // Forget every IN-PROGRESS transfer on both the sending and receiving side
  // (offers, half-received files, the send queue). Completed downloads and
  // chat history are NOT touched here.
  const resetTransferState = () => {
    clearOfferTimer();
    pendingOfferRef.current = null;
    activeOfferIdRef.current = "";
    folderReceiverRef.current?.abort();
    folderReceiverRef.current = null;
    setFolderPickMessage("");
    sendAbortRef.current = true; // stops any send loop that is still running
    incomingOfferRawRef.current = null;
    receiveGuardRef.current.reset();
    setIncomingOffer(null);
    setTrustSender(false);
    setSenderBusy(false);
    setOfferWaiting(false);
    incomingMetaRef.current = null;
    incomingChunksRef.current = [];
    incomingBytesRef.current = 0;
    receivedChunksRef.current = 0;
    sendQueueRef.current = [];
    sendingActiveRef.current = false;
    sendBatchTotalRef.current = 0;
    setSendProgress(0);
    setReceiveProgress(0);
    setSendSpeedText("");
    setReceiveSpeedText("");
    setLargeFileWarning(false);
    setSendingFileName("");
    setSendQueueLabel("");
  };

  /* Lightweight teardown used when the PEER closes first (channel.onclose)
     or after a mutual-consent close completes. Privacy teardown ONLY:
     stops polling, closes the data channel and peer connection, and clears
     pairing code / in-progress transfer buffers — but does NOT navigate away
     and does NOT touch any completed-file state (receivedFiles /
     completedSendItems / sendSummary / blob URLs) or chat history. The user
     stays on the current screen with all download links intact. */
  const closeConnection = () => {
    stopPeerWait();
    stopHeartbeat();
    clearHelloTimer();
    setVersionWarning(false);
    setVerifyStatus("none");
    setVerifyCode("");
    channelOpenRef.current = false;
    peerSetupStartedRef.current = false;
    tokenRef.current = "";
    setCloseRequestState("idle");
    if (pollRef.current !== null) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
    // Actually close the live WebRTC transport (both the data channel and
    // the underlying peer connection). No-ops if already closed/null.
    dataChannelRef.current?.close();
    dataChannelRef.current = null;
    peerConnectionRef.current?.close();
    peerConnectionRef.current = null;
    // Clear pairing/session-specific connection state.
    codeRef.current = "";
    setCode("");
    setQrDataUrl("");
    // Drop only IN-PROGRESS transfers (offers, half-received files, the send
    // queue) — never completed downloads.
    resetTransferState();
    setStatusMessage(
      "Session closed for privacy. Your received files are still available below.",
    );
  };

  const requestCloseSession = () => {
    if (closeRequestState === "awaiting-peer") return;
    if (!dataChannelRef.current || dataChannelRef.current.readyState !== "open") {
      setCloseRequestState("unavailable");
      return;
    }
    sendControl("close-request");
    setCloseRequestState("awaiting-peer");
    if (closeRequestTimerRef.current !== null) {
      clearTimeout(closeRequestTimerRef.current);
    }
    closeRequestTimerRef.current = setTimeout(() => {
      closeRequestTimerRef.current = null;
      setCloseRequestState((prev) => (prev === "awaiting-peer" ? "unavailable" : prev));
    }, 15000);
  };

  const acceptCloseRequest = () => {
    sendControl("close-accept");
    stopPeerWait();
    setCloseRequestState("idle");
    handleReset();
  };

  const declineCloseRequest = () => {
    sendControl("close-decline");
    setCloseRequestState("idle");
  };

  const myRole = (): "creator" | "joiner" =>
    flowRef.current === "sending" ? "creator" : "joiner";

  // The secret pairing token travels ONLY in this header (never URL or body).
  const authHeaders = (): Record<string, string> => ({
    "x-webdrop-token": tokenRef.current,
  });

  // Asks our server for short-lived relay (TURN) servers. Only works with a
  // valid pairing token. If anything goes wrong we simply use STUN only
  // (direct connections still work on most networks).
  const fetchTurnServers = async (): Promise<void> => {
    try {
      const res = await fetch("/api/turn", {
        headers: { "x-webdrop-code": codeRef.current, ...authHeaders() },
        cache: "no-store",
      });
      if (!res.ok) {
        turnIceServersRef.current = [];
        return;
      }
      const json = (await res.json()) as { iceServers?: unknown };
      turnIceServersRef.current = Array.isArray(json.iceServers)
        ? json.iceServers.filter(isIceServer)
        : [];
    } catch {
      turnIceServersRef.current = [];
    }
  };

  const sendSignal = async (data: SignalMessage | { type: string }) => {
    const code = codeRef.current;
    if (!code) return;
    try {
      await fetch("/api/signal", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify({ code, role: myRole(), data }),
      });
    } catch (err) {
      console.error("Error sending signal", err);
    }
  };

  const setupPeerConnection = () => {
    // STUN first (free, direct). The relay (TURN) servers come from our own
    // server with short-lived credentials; nothing secret ships in this file.
    const pc = new RTCPeerConnection({
      iceServers: [
        { urls: "stun:stun.l.google.com:19302" },
        ...turnIceServersRef.current,
      ],
    });
    pc.onicecandidate = (event) => {
      if (event.candidate) {
        sendSignal({ type: "ice-candidate", candidate: event.candidate });
      }
    };
    peerConnectionRef.current = pc;
    return pc;
  };
  // ---------------------------------------------------------------------------
  // Heartbeat / liveness detection. Native connectionstatechange/
  // iceconnectionstatechange events (and datachannel onclose) are slow or
  // unreliable after a hard app-kill / force-close — no graceful shutdown
  // signal is sent, so they can take 30s+ or never fire. Once the channel is
  // open, each side sends { type: "ping" } every 5s; ANY incoming message
  // stamps lastPeerMessageAtRef. >=15s of silence = genuine disconnect.
  // The native close event stays as a backup signal — whichever fires first
  // wins, and triggerUnexpectedDisconnect() de-dupes so the flow (banner +
  // 3s auto-reset) never runs twice.
  const triggerUnexpectedDisconnect = () => {
    // De-dupe: the auto-reset timer only exists while the flow is active,
    // so a racing second signal (heartbeat timeout + native onclose) is a
    // no-op instead of restarting the countdown.
    if (unexpectedResetTimerRef.current !== null) return;
    setUnexpectedDisconnect(true);
    setStatusMessage(
      "The other device disconnected. Returning to the start screen...",
    );
    unexpectedResetTimerRef.current = setTimeout(() => {
      unexpectedResetTimerRef.current = null;
      handleReset();
    }, 3000);
  };

  const stopHeartbeat = () => {
    if (heartbeatIntervalRef.current !== null) {
      clearInterval(heartbeatIntervalRef.current);
      heartbeatIntervalRef.current = null;
    }
  };

  const startHeartbeat = () => {
    stopHeartbeat();
    heartbeatIntervalRef.current = setInterval(() => {
      const channel = dataChannelRef.current;
      if (channel && channel.readyState === "open") {
        try {
          channel.send(JSON.stringify({ type: "ping" }));
        } catch {
          // Send can fail while the channel is dying — the liveness check
          // below and/or onclose will handle the disconnect.
        }
      }
      if (Date.now() - lastPeerMessageAtRef.current >= HEARTBEAT_TIMEOUT_MS) {
        triggerUnexpectedDisconnect();
      }
    }, HEARTBEAT_INTERVAL_MS);
  };

  // ---------------------------------------------------------------------------
  // Everything the OTHER device sends is checked before we act on it.
  // (The pure rules live in app/lib/protocol.ts and are unit-tested.)
  // ---------------------------------------------------------------------------

  // Throws away a half-received file and forgets the accepted offer.
  const dropIncoming = () => {
    receiveGuardRef.current.reset();
    folderReceiverRef.current?.abort();
    folderReceiverRef.current = null;
    incomingMetaRef.current = null;
    incomingChunksRef.current = [];
    incomingBytesRef.current = 0;
    receivedChunksRef.current = 0;
    setReceiveProgress(0);
    setReceiveSpeedText("");
    setLargeFileWarning(false);
  };

  // Tells the sender to stop, discards what we have, and tells the user why.
  const abortIncoming = (reason: string, idOverride?: string) => {
    const id = idOverride ?? receiveGuardRef.current.offerId() ?? "unknown";
    sendJson({ type: "abort", id, reason });
    dropIncoming();
    setTransferNotice(
      reason === "incomplete"
        ? "Transfer failed: incomplete file."
        : reason === "save-failed"
          ? "Could not save the file to your folder. The disk may be full or the folder is no longer available."
          : "Transfer stopped: the other device sent unexpected data.",
    );
  };

  // Receiver: the other device wants to send files -> show Accept / Decline.
  const onIncomingOffer = (id: string, files: OfferFile[]) => {
    // Only one offer at a time.
    if (incomingOfferRawRef.current || receiveGuardRef.current.hasOffer()) {
      sendJson({ type: "offer-decline", id });
      return;
    }
    incomingOfferRawRef.current = { id, files };
    const view = files.map((f) => {
      const safe = sanitizeFileName(f.name);
      return { name: safe, size: f.size, risk: fileRisk(f.name, safe) };
    });
    setTrustSender(false);
    setTransferNotice("");
    setFolderPickMessage("");
    // Offer "save to a folder" where the browser allows it, ticked by default
    // for big transfers (200 MB or more).
    setSaveToFolder(
      supportsFolderSave() &&
        files.reduce((sum, f) => sum + f.size, 0) >= 200 * 1024 * 1024,
    );
    setIncomingOffer({
      id,
      files: view,
      totalSize: files.reduce((sum, f) => sum + f.size, 0),
      hasDanger: view.some((v) => v.risk.level === "danger"),
      hasWarn: view.some((v) => v.risk.level === "warn"),
    });
  };

  // Sender: the other device pressed Accept -> start the queue.
  const onOfferAccepted = (id: string) => {
    const pending = pendingOfferRef.current;
    if (!pending || pending.id !== id) {
      // Accept for an offer we no longer have (we cancelled or timed out at
      // the same moment): tell the other device so it doesn't wait forever.
      sendJson({ type: "abort", id, reason: "no-pending-offer" });
      return;
    }
    clearOfferTimer();
    pendingOfferRef.current = null;
    setOfferWaiting(false);
    activeOfferIdRef.current = id;
    sendAbortRef.current = false;
    sendQueueRef.current = [...pending.files];
    sendBatchTotalRef.current = pending.files.length;
    sendingActiveRef.current = true;
    pumpNext();
  };

  // Sender: the other device pressed Decline.
  const onOfferDeclined = (id: string) => {
    const pending = pendingOfferRef.current;
    if (!pending || pending.id !== id) return;
    clearOfferTimer();
    pendingOfferRef.current = null;
    setOfferWaiting(false);
    setSenderBusy(false);
    setTransferNotice("The other device declined.");
  };

  // Either side: the other device stopped an offer/transfer we were part of.
  const onPeerAbort = (id: string) => {
    if (activeOfferIdRef.current === id || pendingOfferRef.current?.id === id) {
      clearOfferTimer();
      pendingOfferRef.current = null;
      setOfferWaiting(false);
      sendAbortRef.current = true;
      stopSendQueue();
      setTransferNotice("The other device stopped the transfer.");
      return;
    }
    if (receiveGuardRef.current.offerId() === id) {
      dropIncoming();
      setTransferNotice("The other device stopped the transfer.");
    }
  };

  // Receiver: a file of the accepted offer is about to arrive.
  const onFileMetaMessage = (
    m: Extract<ControlMessage, { type: "file-meta" }>,
  ) => {
    const r = receiveGuardRef.current.onFileMeta(m);
    if (!r.ok) {
      abortIncoming(r.reason);
      return;
    }
    incomingMetaRef.current = {
      name: sanitizeFileName(m.name),
      size: m.size,
      mime: m.mime,
    };
    folderReceiverRef.current?.startFile(sanitizeFileName(m.name));
    setLargeFileWarning(m.size > 2 * 1024 * 1024 * 1024);
    incomingChunksRef.current = [];
    incomingBytesRef.current = 0;
    receivedChunksRef.current = 0;
    receiveSpeedRef.current = { lastUpdate: 0, lastBytes: 0 };
    setReceiveSpeedText("");
    setReceiveProgress(0);
  };

  // Receiver: the current file is complete (and its size was verified).
  const onFileEndMessage = (m: Extract<ControlMessage, { type: "file-end" }>) => {
    const r = receiveGuardRef.current.onFileEnd(m);
    const meta = incomingMetaRef.current;
    if (!r.ok || !meta) {
      abortIncoming(r.ok ? "unexpected-end" : r.reason);
      return;
    }
    const folderReceiver = folderReceiverRef.current;
    if (folderReceiver) {
      // Saved straight to the folder: finish the file on disk, then list it.
      incomingMetaRef.current = null;
      incomingBytesRef.current = 0;
      receivedChunksRef.current = 0;
      if (r.finished) folderReceiverRef.current = null;
      void folderReceiver.endFile().then((savedName) => {
        if (savedName === null) return; // the failure was already reported
        const recvId = makeTransferId();
        const clearAt = Date.now() + ITEM_CLEAR_SECONDS * 1000;
        setReceivedFiles((prev) => [
          ...prev,
          { id: recvId, name: savedName, url: "", clearAt, saved: true },
        ]);
        scheduleClear(recvId, ITEM_CLEAR_SECONDS * 1000, () => {
          setReceivedFiles((prev) => prev.filter((f) => f.id !== recvId));
        });
      });
      setReceiveProgress(100);
      setReceiveSpeedText("");
      setLargeFileWarning(false);
      return;
    }
    // A neutral type, so the other device can't make the browser treat the
    // download as a web page or script.
    const blob = new Blob(incomingChunksRef.current, {
      type: "application/octet-stream",
    });
    // Release the raw chunks right away so memory isn't held twice.
    incomingChunksRef.current = [];
    incomingBytesRef.current = 0;
    receivedChunksRef.current = 0;
    incomingMetaRef.current = null;
    const url = URL.createObjectURL(blob);
    receivedUrlsRef.current.push(url);
    // Each completed file gets its own download entry that removes itself
    // 60s after ITS completion.
    const recvId = makeTransferId();
    const clearAt = Date.now() + ITEM_CLEAR_SECONDS * 1000;
    setReceivedFiles((prev) => [
      ...prev,
      { id: recvId, name: meta.name, url, clearAt },
    ]);
    scheduleClear(recvId, ITEM_CLEAR_SECONDS * 1000, () => {
      setReceivedFiles((prev) => {
        const target = prev.find((f) => f.id === recvId);
        if (target) URL.revokeObjectURL(target.url);
        return prev.filter((f) => f.id !== recvId);
      });
    });
    setReceiveProgress(100);
    setReceiveSpeedText("");
    setLargeFileWarning(false);
  };

  // Receiver: one binary chunk of the current file.
  const handleBinaryChunk = (chunk: ArrayBuffer) => {
    const r = receiveGuardRef.current.onChunk(chunk.byteLength);
    const meta = incomingMetaRef.current;
    if (!r.ok || !meta) {
      abortIncoming(r.ok ? "unexpected-data" : r.reason);
      return;
    }
    if (folderReceiverRef.current) {
      // Saving straight to a folder: nothing is kept in memory.
      folderReceiverRef.current.write(chunk);
    } else {
      incomingChunksRef.current.push(chunk);
    }
    incomingBytesRef.current += chunk.byteLength;
    receivedChunksRef.current++;
    const now = Date.now();
    if (now - receiveSpeedRef.current.lastUpdate >= 1000) {
      const dtSec = (now - receiveSpeedRef.current.lastUpdate) / 1000;
      const speed =
        (incomingBytesRef.current - receiveSpeedRef.current.lastBytes) / dtSec;
      receiveSpeedRef.current.lastBytes = incomingBytesRef.current;
      receiveSpeedRef.current.lastUpdate = now;
      setReceiveSpeedText(
        formatSpeedEta(speed, meta.size - incomingBytesRef.current),
      );
    }
    if (receivedChunksRef.current % 10 === 0 && meta.size > 0) {
      setReceiveProgress(
        Math.min(100, Math.floor((incomingBytesRef.current / meta.size) * 100)),
      );
    }
  };

  // The codes did not match (reported by this person or by the other device):
  // close everything and explain why. Best effort tells the other device too.
  const handleVerificationMismatch = (weReportedIt: boolean) => {
    if (weReportedIt) sendJson({ type: "verify-failed" });
    const message = weReportedIt
      ? "Connection closed: you reported that the verification codes did not match. If you did not mistype anything, someone may be interfering. Start a new session."
      : "The other device reported that the verification codes did not match, so the connection was closed for safety. Start a new session.";
    const finish = () => {
      handleReset();
      setErrorMessage(message);
    };
    // Give the notice a moment to leave before the channel is closed.
    if (weReportedIt) setTimeout(finish, 250);
    else finish();
  };

  const handleControlMessage = (msg: ControlMessage) => {
    switch (msg.type) {
      case "ping":
        // Pure heartbeat; the timestamp was already refreshed in onmessage.
        return;
      case "hello":
        clearHelloTimer();
        setVersionWarning(msg.v < PROTOCOL_VERSION);
        return;
      case "chat":
        setMessages((prev) => [...prev, "Peer: " + msg.text].slice(-MAX_MESSAGES));
        return;
      case "close-request":
        setCloseRequestState("incoming");
        return;
      case "close-accept":
        stopPeerWait();
        setCloseRequestState("idle");
        handleReset();
        return;
      case "close-decline":
        stopPeerWait();
        setCloseRequestState("declined");
        return;
      case "verify-failed":
        handleVerificationMismatch(false);
        return;
      case "offer":
        onIncomingOffer(msg.id, msg.files);
        return;
      case "offer-cancel":
        if (incomingOfferRawRef.current?.id === msg.id) {
          incomingOfferRawRef.current = null;
          setIncomingOffer(null);
          setTrustSender(false);
          setTransferNotice("The other device cancelled the transfer.");
        }
        return;
      case "offer-accept":
        onOfferAccepted(msg.id);
        return;
      case "offer-decline":
        onOfferDeclined(msg.id);
        return;
      case "abort":
        onPeerAbort(msg.id);
        return;
      case "file-meta":
        onFileMetaMessage(msg);
        return;
      case "file-end":
        onFileEndMessage(msg);
        return;
    }
  };

  const setupDataChannel = (channel: RTCDataChannel) => {
    dataChannelRef.current = channel;
    channel.binaryType = "arraybuffer";
    channel.onopen = () => {
      setDataChannelOpen(true);
      channelOpenRef.current = true;
      // Liveness heartbeat starts now that the channel is live. Stamp the
      // initial "last seen peer message" time so the 15s window starts at
      // the moment the channel opened.
      lastPeerMessageAtRef.current = Date.now();
      startHeartbeat();
      setStatusMessage("P2P connection established!");
      // Verification code: built from both devices' connection identities.
      // Both screens show the same code unless someone is in the middle.
      setVerifyStatus("none");
      setVerifyCode("");
      const peer = peerConnectionRef.current;
      computeVerificationCode(
        peer?.localDescription?.sdp ?? "",
        peer?.remoteDescription?.sdp ?? "",
      )
        .then((code) => {
          if (!channelOpenRef.current) return; // the session already ended
          if (code) {
            setVerifyCode(code);
            setVerifyStatus("pending");
          } else {
            setVerifyStatus("unavailable");
          }
        })
        .catch(() => setVerifyStatus("unavailable"));
      // Version handshake: tell the other device which protocol we speak and
      // warn the user if they don't answer (probably an older WebDrop).
      sendJson({ type: "hello", v: PROTOCOL_VERSION });
      clearHelloTimer();
      helloTimerRef.current = setTimeout(() => {
        helloTimerRef.current = null;
        setVersionWarning(true);
      }, HELLO_TIMEOUT_MS);
      // The direct peer-to-peer channel is now live, so there is no reason to
      // keep asking the server for signaling messages anymore. Shut the poller
      // down to cut the load on /api/signal for the whole lifetime of a session.
      stopPolling();
    };
        channel.onclose = () => {
      // If the PEER closed first (they accepted our close request, or their
      // side tore down), mirror the lightweight close here so this device's
      // UI also reflects reality — status message, pairing code cleared,
      // polling stopped — while keeping received files and chat history.
      // The guard skips the close events triggered by OUR OWN internal
      // teardown (closeConnection/handleReset null dataChannelRef before
      // the onclose event fires asynchronously).
      if (dataChannelRef.current !== channel) return;
      // Stop the heartbeat first — the channel is gone either way.
      stopHeartbeat();
      // Native close event — kept as a BACKUP signal on top of the
      // heartbeat timeout (whichever fires first wins; the shared trigger
      // de-dupes so the flow never runs twice). If this onclose was NOT
      // caused by our own intentional teardown flag, treat it as an
      // unexpected peer disconnect: banner + 3s auto-reset with "Return Now".
      // The mutual-consent Close Session flow never reaches here —
      // intentionalTeardownRef is set (and dataChannelRef nulled) before its
      // close events fire.
      closeConnection();
      if (!intentionalTeardownRef.current) {
        triggerUnexpectedDisconnect();
      }
    };
    channel.onmessage = (event) => {
      // ANY incoming message from the peer (ping, chat, file chunk, control)
      // refreshes the liveness timestamp used by the heartbeat timeout check.
      lastPeerMessageAtRef.current = Date.now();
      if (typeof event.data === "string") {
        // Text must be a well-formed WebDrop message; anything else is ignored.
        const msg = parseControlMessage(event.data);
        if (msg) handleControlMessage(msg);
        return;
      }
      if (event.data instanceof ArrayBuffer) {
        handleBinaryChunk(event.data);
      }
    };
  };

  const startOffer = async () => {
    // Make sure the relay servers (if any) have been fetched first.
    await turnReadyRef.current;
    const pc = setupPeerConnection();
    const channel = pc.createDataChannel("file-transfer");
    setupDataChannel(channel);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    sendSignal({ type: "offer", sdp: pc.localDescription! });
  };

  const startAnswer = async () => {
    await turnReadyRef.current;
    const pc = setupPeerConnection();
    pc.ondatachannel = (event) => {
      setupDataChannel(event.channel);
    };
  };

  const handleSignal = async (data: SignalMessage) => {
    const pc = peerConnectionRef.current;
    if (!pc) return;
    try {
      if (data.type === "offer") {
        await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        sendSignal({ type: "answer", sdp: pc.localDescription! });
      } else if (data.type === "answer") {
        await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
      } else if (data.type === "ice-candidate") {
        try {
          await pc.addIceCandidate(data.candidate);
        } catch {
          // Candidates can arrive out of order; ignore harmless errors
        }
      }
    } catch (err) {
      console.error("Error handling signaling message", err);
    }
  };

  const onPeerJoined = () => {
    if (peerSetupStartedRef.current) return;
    peerSetupStartedRef.current = true;
    setScreen("connected");
    setStatusMessage(
      flowRef.current === "receiving"
        ? "Connected! (paired with sender)"
        : "Connected! (peer joined)",
    );
    if (flowRef.current === "sending") {
      void startOffer();
    } else {
      void startAnswer();
    }
  };

  const pollOnce = async () => {
    const code = codeRef.current;
    if (!code) return;
    try {
      const res = await fetch(
        `/api/signal?code=${encodeURIComponent(code)}&role=${myRole()}`,
        { headers: authHeaders(), cache: "no-store" },
      );
      if (res.status === 401) {
        // Our pairing session no longer exists on the server (it expired).
        stopPolling();
        if (!channelOpenRef.current) {
          setStatusMessage("This session expired. Please start again.");
        }
        return;
      }
      if (!res.ok) return;
      const json = (await res.json()) as { messages?: unknown[] };
      for (const raw of json.messages ?? []) {
        if (!raw || typeof raw !== "object" || !("type" in raw)) continue;
        const data = raw as { type: string };
        if (data.type === "peer-joined") {
          onPeerJoined();
        } else {
          await handleSignal(raw as SignalMessage);
        }
      }
    } catch (err) {
      console.error("Error while polling for signaling messages", err);
    }
  };

  const startPolling = () => {
    stopPolling();
    pollRef.current = setInterval(() => {
      void pollOnce();
    }, POLL_INTERVAL_MS);
  };

  useEffect(() => {
    return () => {
      stopPolling();
      clearAllPendingClears();
      stopPeerWait();
      clearOfferTimer();
      clearHelloTimer();
      sendAbortRef.current = true;
      if (sendSummaryTimerRef.current !== null) {
        clearTimeout(sendSummaryTimerRef.current);
        sendSummaryTimerRef.current = null;
      }
      dataChannelRef.current?.close();
      peerConnectionRef.current?.close();
      // Cancel a pending unexpected-disconnect auto-reset so the timer can't
      // fire handleReset() against an unmounted component.
      if (unexpectedResetTimerRef.current !== null) {
        clearTimeout(unexpectedResetTimerRef.current);
        unexpectedResetTimerRef.current = null;
      }
      // Stop the heartbeat interval on unmount — nothing may keep ticking
      // (or calling setState-triggering logic) after the component is gone.
      stopHeartbeat();
      // Tear down the QR scanner if it is open when we unmount.
      if (scanLoopRef.current !== null) {
        cancelAnimationFrame(scanLoopRef.current);
        scanLoopRef.current = null;
      }
      scanScannedRef.current = false;
      if (scanStreamRef.current) {
        scanStreamRef.current.getTracks().forEach((t) => t.stop());
        scanStreamRef.current = null;
      }
    };
    // Unmount-only cleanup: closeConnection/handleReset handle the live
    // teardown during the session, so this effect must never re-run.
  }, []);

  // beforeunload warning: while the data channel is open (an active P2P
  // session), warn the user before they refresh, close the tab, or navigate
  // away. The dialog text is browser-controlled and cannot be customized
  // (a deliberate browser security restriction). No listener while on the
  // start screen, so it never nags before a session exists.
  useEffect(() => {
    if (!dataChannelOpen) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dataChannelOpen]);

  // Move keyboard focus into the Accept/Decline popup when it appears.
  useEffect(() => {
    if (incomingOffer) offerDialogRef.current?.focus();
  }, [incomingOffer]);

  // ---------------------------------------------------------------------------
  // QR code scanner (receiver side)
  // ---------------------------------------------------------------------------
  // The "Scan QR Code" button opens a custom camera-based scanner that decodes
  // the same 6-digit code the sender's QR encodes. On a successful scan we feed
  // the code straight into handleConnect — no extra button press needed.
  // All scanner code lives inside the scannerOpen branch; it is a self-
  // contained feature that never touches the existing bulk-file/chat/close flow.

  // Scan loop: draws a frame to an offscreen canvas and runs jsQR on it.
  // Throttled to ~every 200 ms (10 rAF ticks at 60 fps) so the UI stays smooth.
  const scanFrame = () => {
    const video = scanVideoRef.current;
    const canvas = scanCanvasRef.current;
    if (!video || !canvas) return;
    if (video.readyState !== 4) {
      scanLoopRef.current = requestAnimationFrame(scanFrame);
      return;
    }
    scanFrameCountRef.current += 1;
    if (scanFrameCountRef.current % 12 !== 0) {
      scanLoopRef.current = requestAnimationFrame(scanFrame);
      return;
    }
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) {
      scanLoopRef.current = requestAnimationFrame(scanFrame);
      return;
    }
    if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
    }
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const code = jsQR(imageData.data, imageData.width, imageData.height, {
      inversionAttempts: "attemptBoth",
    });
    if (code && /^\d{6}$/.test(code.data.trim())) {
      scanScannedRef.current = true;
      // Stop the camera + loop immediately on detection.
      if (scanStreamRef.current) {
        scanStreamRef.current.getTracks().forEach((t) => t.stop());
        scanStreamRef.current = null;
      }
      if (scanLoopRef.current !== null) {
        cancelAnimationFrame(scanLoopRef.current);
        scanLoopRef.current = null;
      }
      const scanned = code.data.trim();
      setScannerOpen(false);
      setScanError(null);
      void handleConnect(scanned);
      return;
    }
    scanLoopRef.current = requestAnimationFrame(scanFrame);
  };

  const stopScanner = () => {
    if (scanLoopRef.current !== null) {
      cancelAnimationFrame(scanLoopRef.current);
      scanLoopRef.current = null;
    }
    scanScannedRef.current = false;
    if (scanStreamRef.current) {
      scanStreamRef.current.getTracks().forEach((t) => t.stop());
      scanStreamRef.current = null;
    }
    setScannerOpen(false);
    setScanError(null);
    setScanRequesting(false);
  };

  // Attach the camera stream to the <video> element and kick off the decode
  // loop. Called right after permission is granted — but React may not have
  // re-rendered the scanner overlay yet (setScannerOpen was only just
  // called), so the video ref can still be null. Retry on the next animation
  // frame until the element is mounted; never spin forever (give up after
  // ~2s and let the user cancel/retry).
  const attachStream = (attempt = 0) => {
    const video = scanVideoRef.current;
    if (video && scanStreamRef.current) {
      if (video.srcObject !== scanStreamRef.current) {
        video.srcObject = scanStreamRef.current;
      }
      void video.play().catch(() => {
        // Autoplay may be blocked; play() isn't required for drawing frames
        // via drawImage, which works on a paused, loaded video element.
      });
      scanFrameCountRef.current = 0;
      if (scanLoopRef.current === null) {
        scanLoopRef.current = requestAnimationFrame(scanFrame);
      }
      return;
    }
    if (attempt < 120) {
      requestAnimationFrame(() => attachStream(attempt + 1));
    }
  };

  // NOTE: getUserMedia must be invoked while the user's click is still being
  // handled, or browsers will silently skip the permission prompt. This
  // function's body runs synchronously up to the getUserMedia call (no await
  // happens before it), and the button's onClick invokes it directly, so the
  // permission request always originates from the real user gesture.
  const startScanner = async () => {
    setScanError(null);
    if (
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function"
    ) {
      setScannerOpen(false);
      setScanError(
        "No camera available on this device — please enter the code manually.",
      );
      return;
    }
    setScannerOpen(true);
    setScanRequesting(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment" },
      });
      setScanRequesting(false);
      scanStreamRef.current = stream;
      attachStream();
    } catch (err) {
      setScanRequesting(false);
      setScannerOpen(false);
      scanStreamRef.current = null;
      // Map each getUserMedia failure mode to an explicit, actionable
      // message. The manual code entry stays visible and usable in all
      // of these cases (the scanner overlay is closed above).
      const name = err instanceof DOMException ? err.name : "";
      if (name === "NotAllowedError" || name === "SecurityError") {
        setScanError(
          "Camera access was denied. You can enable it in your browser settings, or enter the code manually below.",
        );
      } else if (
        name === "NotFoundError" ||
        name === "OverconstrainedError" ||
        name === "NotReadableError"
      ) {
        setScanError(
          "No camera available on this device — please enter the code manually.",
        );
      } else {
        setScanError(
          "Camera access is needed to scan — you can still enter the code manually below.",
        );
      }
    }
  };

  // Sender entry point: create a room, show the 6-digit code + QR.
  const handleSend = async () => {
    flowRef.current = "sending";
    setIsSender(true);
    setErrorMessage("");
    try {
      const res = await fetch("/api/create-room", { method: "POST" });
      if (res.status === 429) {
        setIsSender(false);
        setErrorMessage("Too many attempts. Please wait a minute and try again.");
        return;
      }
      if (!res.ok)
        throw new Error(`create-room failed with status ${res.status}`);
      const json = (await res.json()) as { code?: unknown; token?: unknown };
      if (
        typeof json.code !== "string" ||
        !/^\d{6}$/.test(json.code) ||
        typeof json.token !== "string"
      ) {
        throw new Error("Unexpected create-room response");
      }
      codeRef.current = json.code;
      tokenRef.current = json.token;
      // Fetch the relay servers in the background; the connection waits for
      // this before it is built (see startOffer).
      turnReadyRef.current = fetchTurnServers();
      setCode(json.code);
      setScreen("sending");
      const dataUrl = await QRCode.toDataURL(json.code);
      setQrDataUrl(dataUrl);
      setStatusMessage("Waiting for the other device to connect...");
      startPolling();
    } catch (err) {
      console.error("Error creating a room", err);
      setIsSender(false);
      setErrorMessage("Could not create a code. Please try again in a moment.");
    }
  };

  // Receiver entry point: join the room for the typed or scanned 6-digit code.
  const handleConnect = async (scannedCode?: string) => {
    const codeToUse = (scannedCode !== undefined ? scannedCode : inputCode).replace(
      /\s+/g,
      "",
    );
    // Check the format here so a typo never costs one of the 10 tries/minute.
    if (!/^\d{6}$/.test(codeToUse)) {
      setErrorMessage("Please enter the 6-digit code.");
      return;
    }
    flowRef.current = "receiving";
    setIsSender(false);
    codeRef.current = codeToUse;
    try {
      const res = await fetch("/api/join-room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: codeToUse }),
      });
      if (res.status === 409) {
        setErrorMessage("That code is already in use. Ask the sender for a new code.");
        return;
      }
      if (res.status === 429) {
        setErrorMessage("Too many attempts. Please wait a minute and try again.");
        return;
      }
      if (!res.ok) {
        setErrorMessage("Code not found, please check and try again.");
        return;
      }
      const json = (await res.json()) as { token?: unknown };
      if (typeof json.token !== "string") {
        throw new Error("Unexpected join-room response");
      }
      tokenRef.current = json.token;
      setErrorMessage("");
      // The receiver builds its connection immediately, so the relay servers
      // must be ready before we continue.
      turnReadyRef.current = fetchTurnServers();
      await turnReadyRef.current;
      startPolling();
      onPeerJoined();
    } catch (err) {
      console.error("Error joining the room", err);
      setErrorMessage("Something went wrong, please try again.");
    }
  };

  const handleSendMessage = () => {
    const text = messageInput.trim().slice(0, MAX_CHAT_CHARS);
    if (!text) return;
    if (sendJson({ type: "chat", text })) {
      // Show our own sent message locally, labeled "You:" so both sides of
      // the two-way chat can see what they typed (not just what they received).
      setMessages((prev) => [...prev, "You: " + text].slice(-MAX_MESSAGES));
      setMessageInput("");
    }
  };

  const CHUNK_SIZE = 64 * 1024;
  const BUFFER_THRESHOLD = 1 * 1024 * 1024;
  const BUFFER_LOW = 512 * 1024;

  const waitForDrain = (): Promise<void> =>
    new Promise((resolve) => {
      const channel = dataChannelRef.current;
      if (!channel || channel.bufferedAmount < BUFFER_THRESHOLD) {
        resolve();
        return;
      }
      channel.bufferedAmountLowThreshold = BUFFER_LOW;
      const done = () => {
        channel.removeEventListener("bufferedamountlow", done);
        channel.removeEventListener("close", done);
        resolve();
      };
      channel.addEventListener("bufferedamountlow", done);
      // Never wait forever if the channel dies while we are waiting.
      channel.addEventListener("close", done);
    });

  const sendSingleFile = async (file: File, fileIndex: number) => {
    const channel = dataChannelRef.current;
    const offerId = activeOfferIdRef.current;
    if (
      !channel ||
      channel.readyState !== "open" ||
      sendAbortRef.current ||
      !offerId
    ) {
      // Channel died or the transfer was stopped: abandon the rest.
      stopSendQueue();
      return;
    }
    const displayName = sanitizeFileName(file.name);
    try {
      channel.send(
        JSON.stringify({
          type: "file-meta",
          id: offerId,
          fileIndex,
          name: file.name,
          size: file.size,
          mime: file.type || "application/octet-stream",
        }),
      );
    } catch {
      stopSendQueue();
      return;
    }
    setSendingFileName(displayName);
    setSendProgress(0);
    sendSpeedRef.current = { lastUpdate: 0, lastBytes: 0 };
    setSendSpeedText("");
    let offset = 0;
    let chunksSent = 0;

    const sendNextChunk = async () => {
      if (sendAbortRef.current || channel.readyState !== "open") {
        stopSendQueue();
        return;
      }
      if (offset >= file.size) {
        try {
          channel.send(
            JSON.stringify({ type: "file-end", id: offerId, fileIndex }),
          );
        } catch {
          stopSendQueue();
          return;
        }
        setSendProgress(100);
        setSendSpeedText("");
        // This file is done — register its own 60s sender-side entry first,
        // then let the queue pump decide what happens next (start the
        // next file, or finish the batch summary).
        const sentId = makeTransferId();
        const sentClearAt = Date.now() + ITEM_CLEAR_SECONDS * 1000;
        setCompletedSendItems((prev) => [
          ...prev,
          { id: sentId, name: displayName, clearAt: sentClearAt },
        ]);
        scheduleClear(sentId, ITEM_CLEAR_SECONDS * 1000, () => {
          setCompletedSendItems((prev) => prev.filter((f) => f.id !== sentId));
        });
        pumpNext();
        return;
      }
      await waitForDrain();
      if (sendAbortRef.current || channel.readyState !== "open") {
        stopSendQueue();
        return;
      }
      const slice = file.slice(offset, offset + CHUNK_SIZE);
      const reader = new FileReader();
      reader.onload = () => {
        if (sendAbortRef.current || channel.readyState !== "open") {
          stopSendQueue();
          return;
        }
        try {
          channel.send(reader.result as ArrayBuffer);
        } catch {
          stopSendQueue();
          return;
        }
        offset += slice.size;
        chunksSent++;
        const now = Date.now();
        if (now - sendSpeedRef.current.lastUpdate >= 1000) {
          const dtSec = (now - sendSpeedRef.current.lastUpdate) / 1000;
          const speed = (offset - sendSpeedRef.current.lastBytes) / dtSec;
          sendSpeedRef.current.lastBytes = offset;
          sendSpeedRef.current.lastUpdate = now;
          setSendSpeedText(formatSpeedEta(speed, file.size - offset));
        }
        if (chunksSent % 10 === 0) {
          setSendProgress(
            Math.min(100, Math.floor((offset / file.size) * 100)),
          );
        }
        void sendNextChunk();
      };
      reader.onerror = () => {
        sendJson({ type: "abort", id: offerId, reason: "read-error" });
        stopSendQueue();
        setTransferNotice("Could not read the file. The transfer was stopped.");
      };
      reader.readAsArrayBuffer(slice);
    };
    void sendNextChunk();
  };

  /* End of a batch: clear the queue label and show "N files sent" for 60s
     (only for real bulk sends). Per-item entries already own their own 60s
     removals, so no session countdown starts here. */
  const finishBatch = () => {
    sendingActiveRef.current = false;
    activeOfferIdRef.current = "";
    setSenderBusy(false);
    const total = sendBatchTotalRef.current;
    sendBatchTotalRef.current = 0;
    setSendQueueLabel("");
    if (total > 1) {
      setSendSummary(`${total} files sent`);
      setSendSummaryClearAt(Date.now() + ITEM_CLEAR_SECONDS * 1000);
      if (sendSummaryTimerRef.current !== null) {
        clearTimeout(sendSummaryTimerRef.current);
      }
      sendSummaryTimerRef.current = setTimeout(() => {
        setSendSummary("");
        setSendSummaryClearAt(0);
        sendSummaryTimerRef.current = null;
      }, ITEM_CLEAR_SECONDS * 1000);
    }
  };

  /* Queue pump: pops the next pending file and sends it. The chunking,
     backpressure, and progress logic inside sendSingleFile is unchanged —
     this just chains the files of ONE accepted offer sequentially. */
  const pumpNext = () => {
    const next = sendQueueRef.current.shift();
    if (!next) {
      finishBatch();
      return;
    }
    const total = sendBatchTotalRef.current;
    const idx = total - sendQueueRef.current.length; // 1-based position
    setSendQueueLabel(total > 1 ? `${idx} of ${total}` : "");
    void sendSingleFile(next, idx - 1);
  };

  /* Entry point for every selection path (file inputs + drag & drop).
     The files are NOT sent yet: we send an OFFER first and only start
     sending after the other device presses Accept. */
  const handleFileSend = (files: FileList | File[] | null) => {
    let valid = files ? Array.from(files) : [];
    if (valid.length === 0) return;
    const channel = dataChannelRef.current;
    if (!channel || channel.readyState !== "open") return;
    if (pendingOfferRef.current || sendingActiveRef.current) {
      setTransferNotice("Please wait for the current transfer to finish.");
      return;
    }
    if (valid.length > MAX_FILES_PER_OFFER) {
      valid = valid.slice(0, MAX_FILES_PER_OFFER);
      setTransferNotice(
        `You can send up to ${MAX_FILES_PER_OFFER} files at a time. The first ${MAX_FILES_PER_OFFER} were selected.`,
      );
    } else {
      setTransferNotice("");
    }
    const id = makeOfferId();
    pendingOfferRef.current = { id, files: valid };
    setSenderBusy(true);
    setOfferWaiting(true);
    setSendSummary("");
    const sent = sendJson({
      type: "offer",
      id,
      files: valid.map((f) => ({
        name: f.name,
        size: f.size,
        mime: f.type || "application/octet-stream",
      })),
    });
    if (!sent) {
      pendingOfferRef.current = null;
      setOfferWaiting(false);
      setSenderBusy(false);
      return;
    }
    clearOfferTimer();
    offerTimerRef.current = setTimeout(() => {
      offerTimerRef.current = null;
      if (pendingOfferRef.current?.id === id) {
        sendJson({ type: "offer-cancel", id });
        pendingOfferRef.current = null;
        setOfferWaiting(false);
        setSenderBusy(false);
        setTransferNotice("No response. Try again.");
      }
    }, OFFER_TIMEOUT_MS);
  };

  // Sender: take back an offer that has not been answered yet.
  const cancelOutgoingOffer = () => {
    const pending = pendingOfferRef.current;
    if (!pending) return;
    sendJson({ type: "offer-cancel", id: pending.id });
    clearOfferTimer();
    pendingOfferRef.current = null;
    setOfferWaiting(false);
    setSenderBusy(false);
  };

  // Receiver: the Accept / Decline buttons of the popup.
  const acceptIncomingOffer = async () => {
    const raw = incomingOfferRawRef.current;
    if (!raw) return;
    if (incomingOffer?.hasDanger && !trustSender) return;
    let receiver: FolderReceiver | null = null;
    if (saveToFolder && supportsFolderSave()) {
      // The folder window must open straight from this click, so this is the
      // first thing we wait for.
      const folder = await pickSaveFolder();
      if (!folder) {
        setFolderPickMessage(
          "No folder was chosen. Choose a folder, or untick the folder option to receive in the browser.",
        );
        return; // the popup stays open
      }
      // The sender may have cancelled while the folder window was open.
      if (incomingOfferRawRef.current?.id !== raw.id) return;
      receiver = createFolderReceiver(folder, () =>
        abortIncoming("save-failed", raw.id),
      );
    }
    folderReceiverRef.current = receiver;
    receiveGuardRef.current.accept(raw.id, raw.files);
    incomingOfferRawRef.current = null;
    setIncomingOffer(null);
    setTrustSender(false);
    setFolderPickMessage("");
    setTransferNotice("");
    sendJson({ type: "offer-accept", id: raw.id });
  };

  const declineIncomingOffer = () => {
    const raw = incomingOfferRawRef.current;
    if (!raw) return;
    sendJson({ type: "offer-decline", id: raw.id });
    incomingOfferRawRef.current = null;
    setIncomingOffer(null);
    setTrustSender(false);
  };

  // Keeps keyboard focus inside the popup; Escape = Decline.
  const handleOfferKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      declineIncomingOffer();
      return;
    }
    if (e.key !== "Tab") return;
    const root = offerDialogRef.current;
    if (!root) return;
    const items = Array.from(
      root.querySelectorAll<HTMLElement>(
        "button:not([disabled]), input:not([disabled])",
      ),
    );
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === root)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const handleFileInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    handleFileSend(e.target.files);
    e.target.value = "";
  };

  const handleDrop = (e: DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    handleFileSend(e.dataTransfer.files);
  };

  const handleReset = () => {
    stopPolling();
    stopPeerWait();
    // Forget every in-progress transfer, offer and pairing secret.
    resetTransferState();
    clearHelloTimer();
    setVersionWarning(false);
    setVerifyStatus("none");
    setVerifyCode("");
    setTransferNotice("");
    channelOpenRef.current = false;
    peerSetupStartedRef.current = false;
    tokenRef.current = "";
    turnIceServersRef.current = [];
    turnReadyRef.current = Promise.resolve();
    stopScanner();
    // Stop the heartbeat so no ping/timeout keeps running after the session
    // legitimately ends (manual start-over, mutual-consent close, Return Now,
    // or the 3s auto-reset itself).
    stopHeartbeat();
    // Cancel any pending unexpected-disconnect auto-reset (a "Return Now"
    // click, or a reset racing the 3s countdown) and clear the flag so the
    // next session starts clean.
    if (unexpectedResetTimerRef.current !== null) {
      clearTimeout(unexpectedResetTimerRef.current);
      unexpectedResetTimerRef.current = null;
    }
    setUnexpectedDisconnect(false);
    setCloseRequestState("idle");
    clearAllPendingClears();
    codeRef.current = "";
    setIsSender(false);
    setScreen("start");
    setCode("");
    setQrDataUrl("");
    setStatusMessage("");
    setInputCode("");
    setErrorMessage("");
    setMessages([]);
    setMessageInput("");
    setDataChannelOpen(false);
    setSendProgress(0);
    setReceiveProgress(0);
    setSendSpeedText("");
    setReceiveSpeedText("");
    setLargeFileWarning(false);
    setSendingFileName("");
    setSendQueueLabel("");
    setSendSummary("");
    setSendSummaryClearAt(0);
    setCompletedSendItems([]);
    if (sendSummaryTimerRef.current !== null) {
      clearTimeout(sendSummaryTimerRef.current);
      sendSummaryTimerRef.current = null;
    }
    setReceivedFiles([]);
    for (const url of receivedUrlsRef.current) {
      URL.revokeObjectURL(url);
    }
    receivedUrlsRef.current = [];
    sendQueueRef.current = [];
    sendingActiveRef.current = false;
    sendBatchTotalRef.current = 0;
    setIsDragging(false);
    incomingMetaRef.current = null;
    incomingChunksRef.current = [];
    incomingBytesRef.current = 0;
    receivedChunksRef.current = 0;
    dataChannelRef.current?.close();
    dataChannelRef.current = null;
    peerConnectionRef.current?.close();
    peerConnectionRef.current = null;
  };
  return (
    <div className="w-full max-w-md rounded-xl border border-[#232B45] bg-[#12172A] p-6 shadow-2xl sm:p-8">
      <div className="mb-8 flex items-center justify-center gap-2.5">
        <svg width="28" height="28" viewBox="0 0 28 28" fill="none" className="shrink-0" aria-hidden="true">
          <path d="M6 14a8 8 0 0 1 16 0" stroke="#5B8DEF" strokeWidth="2.5" strokeLinecap="round" />
          <path d="M10 14a4 4 0 0 1 8 0" stroke="#5B8DEF" strokeWidth="2.5" strokeLinecap="round" />
          <circle cx="14" cy="14" r="2" fill="#5B8DEF" />
        </svg>
        <h1 className="font-[family-name:var(--font-space-grotesk)] text-2xl font-bold tracking-tight text-[#E8ECF5]">
          WebDrop
        </h1>
      </div>
      {screen === "start" && (
        <div className="flex flex-col gap-4">
          <button onClick={handleSend} className="w-full rounded-lg bg-[#5B8DEF] py-3 text-lg font-semibold text-white transition-colors hover:bg-[#4A7DE0] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5B8DEF] focus-visible:ring-offset-2 focus-visible:ring-offset-[#12172A]">Send</button>
          <button onClick={() => setScreen("receiving")} className="w-full rounded-lg border border-[#232B45] bg-transparent py-3 text-lg font-semibold text-[#E8ECF5] transition-colors hover:bg-[#1A2040] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5B8DEF] focus-visible:ring-offset-2 focus-visible:ring-offset-[#12172A]">Receive</button>
          {errorMessage && (<p className="text-center text-sm text-red-400" role="alert">{errorMessage}</p>)}
        </div>
      )}
      {screen === "sending" && (
        <div className="flex flex-col items-center gap-4 text-center">
          <p className="text-sm text-[#8B93A7]">Share this code with the other device:</p>
          <div className={`text-6xl font-bold tracking-widest text-[#E8ECF5] ${dataChannelOpen ? "" : "pulse-glow rounded-xl"}`} style={{ fontFamily: "var(--font-space-grotesk)", padding: "0.25rem 0.5rem" }}>{formatCode(code)}</div>
          {qrDataUrl && (
            <div className={`rounded-xl border border-[#232B45] bg-[#0A0E1A] p-4 ${dataChannelOpen ? "" : "pulse-glow"}`}>
              <img src={qrDataUrl} alt="QR code" className="h-48 w-48 rounded-lg" />
            </div>
          )}
          <p className={`mt-2 text-base font-medium ${dataChannelOpen ? "text-[#34D399]" : "text-[#8B93A7]"}`}>{statusMessage}</p>
          <button onClick={handleReset} className="w-full rounded-lg border border-[#232B45] bg-transparent py-2.5 text-sm font-semibold text-[#8B93A7] transition-colors hover:bg-[#1A2040] hover:text-[#E8ECF5] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5B8DEF]">Cancel</button>
        </div>
      )}
      {screen === "receiving" && (
        <div className="flex flex-col gap-4">
          <p className="text-sm text-[#8B93A7]">Enter the 6-digit code shown on the sender&apos;s device:</p>
          <div className="flex gap-2">
            <input type="text" inputMode="numeric" maxLength={6} autoComplete="off" value={inputCode} onChange={(e) => setInputCode(e.target.value.replace(/\D/g, "").slice(0, 6))} onKeyDown={(e) => { if (e.key === "Enter") void handleConnect(); }} placeholder="482913" className="w-full flex-1 rounded-lg border border-[#232B45] bg-[#0A0E1A] px-4 py-3 text-center font-[family-name:var(--font-space-grotesk)] text-2xl font-semibold tracking-widest text-[#E8ECF5] outline-none placeholder:text-[#8B93A7]/50 focus:ring-2 focus:ring-[#5B8DEF]" />
            <button onClick={() => void handleConnect()} className="rounded-lg bg-[#5B8DEF] px-6 py-3 font-semibold text-white transition-colors hover:bg-[#4A7DE0] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5B8DEF] focus-visible:ring-offset-2 focus-visible:ring-offset-[#12172A]">Connect</button>
          </div>
          <button onClick={() => void startScanner()} className="w-full rounded-lg border border-[#232B45] bg-transparent py-3 font-semibold text-[#E8ECF5] transition-colors hover:bg-[#1A2040] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5B8DEF] focus-visible:ring-offset-2 focus-visible:ring-offset-[#12172A]">Scan QR Code</button>
          {scanError && (<p className="text-center text-sm text-red-400">{scanError}</p>)}
          {errorMessage && (<p className="text-center text-sm text-red-400" role="alert">{errorMessage}</p>)}
          <button onClick={handleReset} className="w-full rounded-lg border border-transparent bg-transparent py-2 text-sm font-semibold text-[#8B93A7] transition-colors hover:text-[#E8ECF5] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5B8DEF]">Back</button>
        </div>
      )}
      {scannerOpen && (
        /* QR scanner: a live camera preview with an overlay frame. The decode
            loop in scanFrame runs against the video via an offscreen canvas
            (jsQR) and auto-connects on a valid 6-digit code. */
        <div className="flex flex-col items-center gap-4">
          <p className="text-sm text-[#8B93A7]">Point the camera at the sender&apos;s QR code:</p>
          <div className="relative h-64 w-64 overflow-hidden rounded-xl border border-[#232B45] bg-black">
            <video ref={scanVideoRef} playsInline muted className="h-full w-full object-cover" />
            {/* While the browser's permission prompt is pending the preview is
                necessarily black — tell the user what's happening instead of
                leaving a silent black box. */}
            {scanRequesting && (
              <div className="absolute inset-0 flex items-center justify-center p-4 text-center text-sm text-[#8B93A7]">
                Requesting camera access...
              </div>
            )}
            {/* Corner brackets marking the scan zone */}
            <div className="pointer-events-none absolute inset-0">
              <span className="absolute left-3 top-3 h-8 w-8 rounded-tl-lg border-l-4 border-t-4 border-[#5B8DEF]" />
              <span className="absolute right-3 top-3 h-8 w-8 rounded-tr-lg border-r-4 border-t-4 border-[#5B8DEF]" />
              <span className="absolute bottom-3 left-3 h-8 w-8 rounded-bl-lg border-b-4 border-l-4 border-[#5B8DEF]" />
              <span className="absolute bottom-3 right-3 h-8 w-8 rounded-br-lg border-b-4 border-r-4 border-[#5B8DEF]" />
            </div>
          </div>
          <canvas ref={scanCanvasRef} className="hidden" />
          <button onClick={stopScanner} className="w-full rounded-lg border border-[#232B45] bg-transparent py-3 text-lg font-semibold text-[#E8ECF5] transition-colors hover:bg-[#1A2040] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5B8DEF] focus-visible:ring-offset-2 focus-visible:ring-offset-[#12172A]">Cancel</button>
        </div>
      )}
      {screen === "connected" && (
        <div className="flex flex-col items-center gap-5 text-center">
          <div className="flex h-14 w-14 items-center justify-center rounded-full bg-[#34D399]/10 ring-2 ring-[#34D399]/30">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4 12.5l5 5L20 7" stroke="#34D399" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </div>
          <p className="text-lg font-semibold text-[#E8ECF5]">{statusMessage}</p>
          {versionWarning && (
            <p className="w-full rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-300" role="status">
              The other device may be running an older version of WebDrop. Ask them to refresh the page (or reopen the app).
            </p>
          )}
          {transferNotice && (
            <p className="w-full rounded-lg border border-[#232B45] bg-[#0A0E1A] px-3 py-2 text-xs text-[#E8ECF5]" role="status" aria-live="polite">
              {transferNotice}
            </p>
          )}
          {dataChannelOpen && verifyStatus === "pending" && (
            <div className="w-full rounded-xl border border-[#5B8DEF]/40 bg-[#5B8DEF]/10 p-4 text-left" role="region" aria-label="Verify this connection">
              <p className="text-sm font-semibold text-[#E8ECF5]">Verify this connection</p>
              <p className="mt-1 text-xs text-[#8B93A7]">
                Both devices should show the same code. Compare them in person, on a call, or in another chat app. If they are different, someone may be interfering.
              </p>
              <p className="mt-3 select-all text-center font-mono text-2xl font-bold tracking-widest text-[#E8ECF5]" aria-label={`Verification code ${verifyCode}`}>
                {verifyCode}
              </p>
              <div className="mt-3 flex gap-2">
                <button onClick={() => setVerifyStatus("confirmed")} className="flex-1 rounded-lg bg-[#34D399] py-2.5 text-sm font-semibold text-[#0A0E1A] transition-colors hover:bg-[#2BC08A] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#34D399]">Codes match</button>
                <button onClick={() => handleVerificationMismatch(true)} className="flex-1 rounded-lg border border-red-500/50 py-2.5 text-sm font-semibold text-red-300 transition-colors hover:bg-red-500/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-400">Codes differ</button>
              </div>
            </div>
          )}
          {dataChannelOpen && verifyStatus === "confirmed" && (
            <p className="w-full rounded-lg border border-[#34D399]/30 bg-[#34D399]/10 px-3 py-2 text-xs text-[#34D399]" role="status">
              Connection verified. You confirmed both devices show {verifyCode}.
            </p>
          )}
          {dataChannelOpen && verifyStatus === "unavailable" && (
            <p className="w-full rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-300" role="status">
              This device could not create a verification code. Only continue if you are sure who you are connected to.
            </p>
          )}
          {dataChannelOpen && (
            <div className="flex w-full flex-col gap-4 border-t border-[#232B45] pt-5">
              {/* Text messenger is TWO-way: both the sending and receiving
                  devices can type & send once dataChannelOpen is true.
                  Messages render as chat bubbles: sent messages align right
                  in electric blue, received align left in a neutral bubble —
                  alignment + color convey who sent what. Stored strings keep
                  their "You: "/"Peer: " prefixes; they are stripped at
                  render time only. */}
              <div className="flex gap-2">
                <input type="text" value={messageInput} onChange={(e) => setMessageInput(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") handleSendMessage(); }} maxLength={MAX_CHAT_CHARS} placeholder="Type a message" className="w-full flex-1 rounded-xl border border-[#232B45] bg-[#0A0E1A] px-4 py-2.5 text-[#E8ECF5] outline-none placeholder:text-[#8B93A7]/50 focus:ring-2 focus:ring-[#5B8DEF]" />
                <button onClick={handleSendMessage} className="rounded-xl bg-[#5B8DEF] px-4 py-2.5 font-semibold text-white transition-colors hover:bg-[#4A7DE0] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5B8DEF] focus-visible:ring-offset-2 focus-visible:ring-offset-[#12172A]">Send Message</button>
              </div>
              {messages.length > 0 && (
                /* Chat log: bounded height, scrolls once it grows long. */
                <ul className="flex max-h-56 w-full flex-col gap-2 overflow-y-auto rounded-xl border border-[#232B45] bg-[#0A0E1A] p-3 text-left">
                  {messages.map((msg, i) => {
                    const mine = msg.startsWith("You: ");
                    return (
                      <li key={i} className={`flex ${mine ? "justify-end" : "justify-start"}`}>
                        <span
                          className={`max-w-[85%] break-words rounded-2xl px-3.5 py-2 text-sm leading-snug ${
                            mine
                              ? "rounded-br-md bg-[#5B8DEF] text-white"
                              : "rounded-bl-md bg-[#1A2036] text-[#E8ECF5]"
                          }`}
                        >
                          {mine ? msg.slice(5) : msg.slice(6)}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
          {dataChannelOpen && (
            <div className="flex w-full flex-col gap-4 border-t border-[#232B45] pt-5">
              {/* SEND OPTIONS — one-way: only the original SENDING device sees
                  these controls (isSender); the receiving device has no way to
                  send files back. All three inputs reuse the same handleFileSend
                  pipeline (via handleFileInputChange) — no duplication of the
                  chunking/backpressure/progress logic. */}
              {isSender && (
              <div className={`grid grid-cols-1 gap-3 sm:grid-cols-3 ${senderBusy ? "pointer-events-none opacity-50" : ""}`} aria-busy={senderBusy}>
                {/* Files — also stays the drag-and-drop target (as before) */}
                <label
                  onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
                  onDragLeave={() => setIsDragging(false)}
                  onDrop={handleDrop}
                  className={`flex cursor-pointer flex-col items-center justify-center gap-2.5 rounded-xl border px-2 py-4 text-center transition-colors ${isDragging ? "border-[#5B8DEF] bg-[#5B8DEF]/10" : "border-[#232B45] hover:border-[#5B8DEF]/50 hover:bg-[#1A2040]"}`}
                >
                  {/* Duotone tile: tinted rounded square behind a solid blue
                      icon — reads better on the navy card than thin outlines. */}
                  <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#5B8DEF]/10">
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                      <path d="M6 3h9l5 5v13H6z" stroke="#5B8DEF" strokeWidth="1.75" strokeLinejoin="round" />
                      <path d="M14 3v6h6" stroke="#5B8DEF" strokeWidth="1.75" strokeLinejoin="round" />
                      <path d="M9 12h6M9 16h6" stroke="#5B8DEF" strokeWidth="1.75" strokeLinecap="round" />
                    </svg>
                  </span>
                  <span className="text-sm font-medium text-[#E8ECF5]">Files</span>
                  <span className="text-[10px] text-[#8B93A7]/70">or drag &amp; drop here</span>
                  {/* Files opens the general file browser with NO type
                      restriction — any file can be picked. The restrictive
                      Photo/Video and Camera options handle media separately. */}
                  <input type="file" multiple disabled={senderBusy} className="hidden" onChange={handleFileInputChange} />
                </label>

                {/* Photo & Video — opens the gallery/photo picker filtered to media.
                    multiple: several photos/videos can be picked and queued. */}
                <label className="flex cursor-pointer flex-col items-center justify-center gap-2.5 rounded-xl border border-[#232B45] px-2 py-4 text-center transition-colors hover:border-[#5B8DEF]/50 hover:bg-[#1A2040]">
                  <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#5B8DEF]/10">
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                      <rect x="3" y="4" width="18" height="16" rx="2.5" stroke="#5B8DEF" strokeWidth="1.75" />
                      <circle cx="9" cy="9" r="2" stroke="#5B8DEF" strokeWidth="1.75" />
                      <path d="M5 17l4-4 3 3 2-2 4 3" stroke="#5B8DEF" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </span>
                  <span className="text-sm font-medium text-[#E8ECF5]">Photo/Video</span>
                  <input type="file" accept="image/*,video/*" multiple disabled={senderBusy} className="hidden" onChange={handleFileInputChange} />
                </label>

                {/* Camera — on supported mobile browsers (Android Chrome, iPhone
                    Safari) this opens the live camera for a PHOTO: capture="environment"
                    prompts for camera permission and launches the native camera UI
                    (reliable, standards-based). On desktop it falls back to the file
                    picker (acceptable there). Note: true in-browser VIDEO recording
                    from the camera isn't reliably supported this way across all phones
                    — that would need a separate MediaRecorder-based custom UI, which is
                    a bigger feature. For now, Camera is scoped to live PHOTO capture only. */}
                <label className="flex cursor-pointer flex-col items-center justify-center gap-2.5 rounded-xl border border-[#232B45] px-2 py-4 text-center transition-colors hover:border-[#5B8DEF]/50 hover:bg-[#1A2040]">
                  <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#5B8DEF]/10">
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                      <path d="M4 7h3l2-2h6l2 2h3v12H4z" stroke="#5B8DEF" strokeWidth="1.75" strokeLinejoin="round" />
                      <circle cx="12" cy="13" r="3.5" stroke="#5B8DEF" strokeWidth="1.75" />
                    </svg>
                  </span>
                  <span className="text-sm font-medium text-[#E8ECF5]">Camera</span>
                  <input type="file" accept="image/*" capture="environment" disabled={senderBusy} className="hidden" onChange={handleFileInputChange} />
                </label>
              </div>
              )}
              {offerWaiting && (
                <div className="flex items-center justify-between gap-3 rounded-lg border border-[#232B45] bg-[#0A0E1A] px-3 py-2.5" role="status">
                  <p className="text-xs text-[#8B93A7]">Waiting for the other device to accept...</p>
                  <button onClick={cancelOutgoingOffer} className="shrink-0 rounded-md border border-[#232B45] px-3 py-1.5 text-xs font-semibold text-[#E8ECF5] transition-colors hover:bg-[#1A2040] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5B8DEF]">Cancel</button>
                </div>
              )}
              {sendingFileName && (
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-baseline justify-between gap-2">
                    {/* Bulk sends show the position in the queue, e.g.
                        "Sending 2 of 5: name.jpg"; single sends keep the
                        plain "Sending name.jpg". min-w-0 + break-all let a
                        long filename wrap inside the row. */}
                    <p className="min-w-0 break-all text-xs text-[#8B93A7]">
                      Sending{sendQueueLabel ? ` ${sendQueueLabel}:` : ""} {sendingFileName}
                    </p>
                    <p className="shrink-0 text-xs font-medium text-[#E8ECF5]">{sendProgress}%</p>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-[#232B45]"><div className="h-2 rounded-full bg-[#5B8DEF] transition-all" style={{ width: `${sendProgress}%` }} /></div>
                  {sendSpeedText && (<p className="text-xs text-[#8B93A7]">{sendSpeedText}</p>)}
                </div>
              )}
              {sendSummary && (
                /* "N files sent" confirmation after a bulk queue finishes;
                    auto-clears 60s after the batch completed. */
                <p className="text-xs font-semibold text-[#34D399]">{sendSummary}{sendSummaryClearAt > 0 && (<span className="font-normal text-[#8B93A7]"> (removed in {Math.max(0, Math.ceil((sendSummaryClearAt - nowMs) / 1000))}s)</span>)}</p>
              )}
              {receiveProgress > 0 && receiveProgress < 100 && (
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-baseline justify-between gap-2">
                    <p className="min-w-0 text-xs text-[#8B93A7]">Receiving file</p>
                    <p className="shrink-0 text-xs font-medium text-[#E8ECF5]">{receiveProgress}%</p>
                  </div>
                  {largeFileWarning && (<p className="text-xs text-amber-400">Files over 2GB may not work reliably in this version</p>)}
                  <div className="h-2 w-full overflow-hidden rounded-full bg-[#232B45]"><div className="h-2 rounded-full bg-[#5B8DEF] transition-all" style={{ width: `${receiveProgress}%` }} /></div>
                  {receiveSpeedText && (<p className="text-xs text-[#8B93A7]">{receiveSpeedText}</p>)}
                </div>
              )}
              {completedSendItems.length > 0 && (
                <ul className="flex w-full flex-col gap-2">
                  {completedSendItems.map((item) => (
                    <li key={item.id} className="flex items-center justify-between gap-2 rounded-lg border border-[#232B45] bg-[#0A0E1A] px-3 py-2 text-xs text-[#8B93A7]">
                      <span className="min-w-0 break-all">Sent {item.name}</span>
                      <span className="shrink-0">Removed in {Math.max(0, Math.ceil((item.clearAt - nowMs) / 1000))}s</span>
                    </li>
                  ))}
                </ul>
              )}
              {receivedFiles.length > 0 && (
                /* Receiver's download list: one entry per completed file.
                    Bulk sends end with several links stacked vertically,
                    each downloading its own file (download={file.name}
                    keeps the full original filename). */
                <ul className="flex w-full flex-col gap-2">
                  {receivedFiles.map((file) => (
                    <li key={file.id} className="flex flex-col gap-1">
                      {file.saved ? (
                        <p className="block w-full break-all rounded-xl border border-[#34D399]/40 bg-[#34D399]/10 px-4 py-3 text-center text-sm font-semibold text-[#34D399]">Saved to your folder: {file.name}</p>
                      ) : (
                      <a href={file.url} download={file.name} className="block w-full break-all rounded-xl bg-[#34D399] px-4 py-3 text-center text-sm font-semibold text-[#0A0E1A] shadow-[0_0_20px_rgba(52,211,153,0.15)] transition-colors hover:bg-[#2BC08A] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#34D399] focus-visible:ring-offset-2 focus-visible:ring-offset-[#12172A]">Download {file.name}</a>
                      )}
                      <p className="text-center text-[11px] text-[#8B93A7]">Removed in {Math.max(0, Math.ceil((file.clearAt - nowMs) / 1000))}s</p>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {unexpectedDisconnect && (
            <div className="w-full rounded-lg border border-[#232B45] bg-[#0A0E1A] p-4">
              <p className="text-sm font-semibold text-[#E8ECF5]">The other device disconnected. Returning to the start screen...</p>
              <p className="mt-1 text-xs text-[#8B93A7]">The connection was lost — the other device may have closed the tab or lost its network. You&apos;ll be back on the start screen in a moment.</p>
              {/* Auto-reset countdown (~3s); "Return Now" skips the wait. */}
              <button onClick={handleReset} className="mt-3 w-full rounded-lg bg-[#5B8DEF] py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[#4A7DE0] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5B8DEF]">Return Now</button>
            </div>
          )}
          {closeRequestState === "awaiting-peer" && (
            <p className="rounded-lg border border-[#232B45] bg-[#0A0E1A] px-3 py-2 text-xs text-[#8B93A7]">Waiting for the other device to confirm closing the session...</p>
          )}
          {closeRequestState === "declined" && (
            <p className="rounded-lg border border-[#232B45] bg-[#0A0E1A] px-3 py-2 text-xs text-[#8B93A7]">The other device declined to close the session.</p>
          )}
          {closeRequestState === "unavailable" && (
            <p className="rounded-lg border border-[#232B45] bg-[#0A0E1A] px-3 py-2 text-xs text-[#8B93A7]">The other device is unavailable. You can keep sharing or start over.</p>
          )}
          {closeRequestState === "incoming" && (
            <div className="rounded-lg border border-[#232B45] bg-[#0A0E1A] p-4 text-center">
              <p className="text-sm font-semibold text-[#E8ECF5]">The other device wants to close this session.</p>
              <p className="mt-1 text-xs text-[#8B93A7]">Closing clears the connection on both devices.</p>
              <div className="mt-3 flex gap-2">
                <button onClick={acceptCloseRequest} className="flex-1 rounded-lg bg-[#5B8DEF] py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[#4A7DE0] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5B8DEF]">Agree</button>
                <button onClick={declineCloseRequest} className="flex-1 rounded-lg border border-[#232B45] py-2.5 text-sm font-semibold text-[#8B93A7] transition-colors hover:bg-[#1A2040] hover:text-[#E8ECF5] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5B8DEF]">Decline</button>
              </div>
            </div>
          )}
          <button onClick={dataChannelOpen ? requestCloseSession : handleReset} className="w-full rounded-lg border border-[#232B45] bg-transparent py-3 font-semibold text-[#8B93A7] transition-colors hover:bg-[#1A2040] hover:text-[#E8ECF5] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5B8DEF] focus-visible:ring-offset-2 focus-visible:ring-offset-[#12172A]">{dataChannelOpen ? "Close Session" : "Cancel"}</button>
        </div>
      )}
      {incomingOffer && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div
            ref={offerDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="offer-title"
            tabIndex={-1}
            onKeyDown={handleOfferKeyDown}
            className="max-h-[90vh] w-full max-w-sm overflow-y-auto rounded-xl border border-[#232B45] bg-[#12172A] p-5 text-left shadow-2xl outline-none"
          >
            <h2 id="offer-title" className="font-[family-name:var(--font-space-grotesk)] text-lg font-bold text-[#E8ECF5]">
              Accept this transfer?
            </h2>
            <p className="mt-1 text-sm text-[#8B93A7]">
              The other device wants to send {incomingOffer.files.length} {incomingOffer.files.length === 1 ? "file" : "files"}, {formatBytes(incomingOffer.totalSize)} in total.
            </p>
            <ul className="mt-3 flex flex-col gap-1.5">
              {incomingOffer.files.slice(0, 5).map((f, i) => (
                <li key={i} className="flex items-baseline justify-between gap-3 rounded-lg bg-[#0A0E1A] px-3 py-2 text-xs">
                  <span className="min-w-0 break-all text-[#E8ECF5]">{f.name}</span>
                  <span className="shrink-0 text-[#8B93A7]">{formatBytes(f.size)}</span>
                </li>
              ))}
            </ul>
            {incomingOffer.files.length > 5 && (
              <p className="mt-1.5 text-xs text-[#8B93A7]">and {incomingOffer.files.length - 5} more</p>
            )}
            {supportsFolderSave() && (
              <label className="mt-3 flex cursor-pointer items-start gap-2 text-xs text-[#E8ECF5]">
                <input type="checkbox" checked={saveToFolder} onChange={(e) => setSaveToFolder(e.target.checked)} className="mt-0.5" />
                <span>Save straight to a folder on this computer (recommended for large files)</span>
              </label>
            )}
            {folderPickMessage && (
              <p className="mt-2 text-xs text-amber-300" role="alert">{folderPickMessage}</p>
            )}
            {incomingOffer.totalSize >= 1024 * 1024 * 1024 && !(supportsFolderSave() && saveToFolder) && (
              <p className="mt-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
                Large transfer: this browser keeps the file in memory while receiving, so it may fail on phones or low-memory devices.
              </p>
            )}
            {verifyStatus === "pending" && (
              <p className="mt-3 rounded-lg border border-[#5B8DEF]/40 bg-[#5B8DEF]/10 px-3 py-2 text-xs text-[#E8ECF5]">
                This connection is not verified yet. Compare the code on the main screen with the other person before accepting files you did not expect.
              </p>
            )}
            {incomingOffer.hasDanger && (
              <p className="mt-3 rounded-lg border border-red-500/50 bg-red-500/10 px-3 py-2 text-xs text-red-300">
                This file may be disguised. Only accept it if you completely trust the sender.
              </p>
            )}
            {incomingOffer.files.some((f) => f.risk.level !== "none") && (
              <ul className="mt-2 flex flex-col gap-1">
                {incomingOffer.files.flatMap((f, i) =>
                  f.risk.reasons.map((reason, j) => (
                    <li key={`${i}-${j}`} className={`text-xs ${f.risk.level === "danger" ? "text-red-300" : "text-amber-300"}`}>
                      {f.name}: {reason}
                    </li>
                  )),
                )}
              </ul>
            )}
            {incomingOffer.hasWarn && !incomingOffer.hasDanger && (
              <p className="mt-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
                This includes a program or script file. Only accept it if you know where it came from.
              </p>
            )}
            {incomingOffer.hasDanger && (
              <label className="mt-3 flex cursor-pointer items-start gap-2 text-xs text-[#E8ECF5]">
                <input type="checkbox" checked={trustSender} onChange={(e) => setTrustSender(e.target.checked)} className="mt-0.5" />
                <span>I trust this sender</span>
              </label>
            )}
            <div className="mt-4 flex gap-2">
              <button
                onClick={acceptIncomingOffer}
                disabled={incomingOffer.hasDanger && !trustSender}
                className="flex-1 rounded-lg bg-[#5B8DEF] py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[#4A7DE0] disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5B8DEF]"
              >
                Accept
              </button>
              <button
                onClick={declineIncomingOffer}
                className="flex-1 rounded-lg border border-[#232B45] py-2.5 text-sm font-semibold text-[#E8ECF5] transition-colors hover:bg-[#1A2040] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5B8DEF]"
              >
                Decline
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
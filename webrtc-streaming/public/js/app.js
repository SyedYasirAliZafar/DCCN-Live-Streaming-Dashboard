/**
 * ============================================================
 * FILE: public/js/app.js
 * PURPOSE: Complete WebRTC client-side logic.
 *
 * ARCHITECTURE OVERVIEW:
 * ┌──────────────┐   Socket.io/TCP   ┌──────────────────┐
 * │  Broadcaster │ ◄────────────────► │  Signaling Server│
 * │  (this file) │   Socket.io/TCP   │  (Node.js)       │
 * │              │ ◄────────────────► │                  │
 * │    Viewer    │                   └──────────────────┘
 * └──────┬───────┘
 *        │  WebRTC / RTP over UDP (direct P2P, NO server)
 *        └──────────────► Viewer browser
 *
 * SIGNALING FLOW (SDP Exchange):
 *  1. Broadcaster creates room → server registers it
 *  2. Viewer joins room → server tells broadcaster
 *  3. Broadcaster creates RTCPeerConnection, adds media tracks
 *  4. Broadcaster creates SDP Offer → sends to server → viewer
 *  5. Viewer creates RTCPeerConnection, sets remote description
 *  6. Viewer creates SDP Answer → sends to server → broadcaster
 *  7. Both sides exchange ICE candidates (via server, TCP)
 *  8. ICE selects best UDP path → P2P connection established
 *  9. Video flows via RTP over UDP — server NOT involved anymore
 * ============================================================
 */

"use strict";

// ─── STUN Server Configuration ───────────────────────────────
/**
 * STUN (Session Traversal Utilities for NAT) — RFC 5389
 *
 * PURPOSE: Most devices sit behind NAT (Network Address Translation)
 * routers. Their private IP (e.g. 192.168.1.x) is not reachable from
 * the internet or even other subnets. STUN lets a client discover its
 * PUBLIC IP and port as seen by the internet (called the "server-
 * reflexive candidate"). WebRTC then shares this public address with
 * the remote peer so they can reach each other directly.
 *
 * HOW IT WORKS:
 *   Client ──── STUN Binding Request ────► STUN Server (Google)
 *   Client ◄─── Your public IP:port ─────  STUN Server
 *   Client shares public IP with peer via signaling server (TCP)
 *   Peer tries to connect to your public IP:port (UDP hole-punch)
 *
 * FOR LOCAL DEMO: If both peers are on the same LAN, STUN may not
 * be needed (host candidates work), but it's included for realism
 * and production readiness.
 */
const ICE_SERVERS = {
  iceServers: [
    { urls: "stun:stun.l.google.com:19302" },   // Google's free STUN server
    { urls: "stun:stun1.l.google.com:19302" },  // Backup STUN server
    { urls: "stun:stun.cloudflare.com:3478" },  // Cloudflare STUN
  ],
};

// ─── Application State ────────────────────────────────────────
const state = {
  socket: null,             // Socket.io connection to signaling server
  localStream: null,        // MediaStream from getUserMedia (broadcaster)
  peerConnections: {},      // Map<viewerId, RTCPeerConnection> (broadcaster)
  peerConnection: null,     // Single RTCPeerConnection (viewer)
  roomId: null,             // Current room ID
  role: null,               // 'broadcaster' | 'viewer'
  broadcasterId: null,      // broadcaster's socket.id (viewer only)
  viewerCount: 0,
};

// ─── View Router ──────────────────────────────────────────────
function showView(viewName) {
  document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
  document.getElementById(`${viewName}-view`).classList.add("active");
}

// ─── Socket.io Connection ─────────────────────────────────────
/**
 * Connect to the signaling server over WebSocket (TCP).
 * Socket.io upgrades from HTTP polling to WebSocket automatically.
 * This is the CONTROL PLANE — only signaling messages flow here.
 * Media (video/audio) will flow directly peer-to-peer via WebRTC.
 */
function connectSocket() {
  if (state.socket?.connected) return;

  state.socket = io(); // Connects to same host serving the page

  state.socket.on("connect", () => {
    console.log("[Socket] Connected to signaling server:", state.socket.id);
  });

  state.socket.on("disconnect", () => {
    console.log("[Socket] Disconnected from signaling server");
    showToast("Disconnected from server");
  });

  // ── BROADCASTER: A new viewer wants to watch ───────────────
  /**
   * Server relays viewer-joined → broadcaster must initiate
   * the WebRTC offer/answer handshake with that specific viewer.
   */
  state.socket.on("viewer-joined", ({ viewerId, viewerName }) => {
    console.log(`[Signaling] Viewer joined: ${viewerName} (${viewerId})`);
    addViewerToList(viewerId, viewerName);
    createOfferForViewer(viewerId);
  });

  // ── BOTH: Receive SDP Offer ────────────────────────────────
  /**
   * Viewer receives broadcaster's SDP Offer.
   * SDP describes: codecs (VP8/H.264), resolution, bitrate,
   *   media direction (sendonly/recvonly), SSRC identifiers.
   */
  state.socket.on("offer", ({ sdp, senderId }) => {
    console.log("[Signaling] Received SDP offer from:", senderId);
    handleOffer(sdp, senderId);
  });

  // ── BOTH: Receive SDP Answer ───────────────────────────────
  state.socket.on("answer", ({ sdp, senderId }) => {
    console.log("[Signaling] Received SDP answer from:", senderId);
    handleAnswer(sdp, senderId);
  });

  // ── BOTH: Receive ICE Candidate ───────────────────────────
  /**
   * ICE candidates describe network paths. Types:
   *  - host:      Local LAN IP (e.g. 192.168.1.5)
   *  - srflx:     STUN-discovered public IP
   *  - relay:     TURN relay (not used here)
   * ICE tries them in priority order (host > srflx > relay).
   */
  state.socket.on("ice-candidate", ({ candidate, senderId }) => {
    addIceCandidate(candidate, senderId);
  });

  // ── VIEWER: Broadcaster left ───────────────────────────────
  state.socket.on("broadcast-ended", ({ message }) => {
    console.log("[Stream] Broadcast ended:", message);
    showToast(message);
    cleanup();
    setTimeout(() => { showView("lobby"); loadRooms(); }, 2000);
  });

  // ── BROADCASTER: Viewer left ───────────────────────────────
  state.socket.on("viewer-left", ({ viewerId }) => {
    console.log("[Stream] Viewer left:", viewerId);
    closeViewerConnection(viewerId);
    removeViewerFromList(viewerId);
  });

  // ── ALL: Viewer count update ───────────────────────────────
  state.socket.on("viewer-count", (count) => {
    state.viewerCount = count;
    updateViewerCountDisplay(count);
  });

  // ── ALL: Room list update ──────────────────────────────────
  state.socket.on("rooms-updated", (rooms) => {
    renderRoomList(rooms);
  });
}

// ─── BROADCASTER: Start Broadcasting ─────────────────────────
async function startBroadcast() {
  const name = document.getElementById("broadcaster-name").value.trim() || "Broadcaster";
  connectSocket();

  try {
    /**
     * getUserMedia: Request webcam + microphone access from browser.
     * Returns a MediaStream containing MediaStreamTracks.
     * These tracks will be added to each RTCPeerConnection.
     *
     * NETWORKING: The browser captures raw frames via OS APIs,
     * then WebRTC encodes them (VP8/H.264) and fragments into
     * RTP packets for transmission over UDP.
     */
    state.localStream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
      audio: true,
    });

    // Show local preview (muted to prevent echo)
    document.getElementById("local-video").srcObject = state.localStream;
    state.role = "broadcaster";

    // Register room with signaling server
    state.socket.emit("create-room", { broadcasterName: name }, ({ success, roomId, error }) => {
      if (!success) {
        showToast(`Error: ${error}`);
        return;
      }
      state.roomId = roomId;
      document.getElementById("bc-room-id").textContent = roomId;
      document.getElementById("bc-status").textContent = "Live — Waiting for viewers";
      document.getElementById("bc-status").classList.add("connected");
      showView("broadcast");
      showToast(`Room created: ${roomId}`);
    });
  } catch (err) {
    console.error("[Media] getUserMedia error:", err);
    showToast("Camera access denied. Please allow camera/mic permission.");
  }
}

// ─── BROADCASTER: Create WebRTC Offer for a Viewer ───────────
/**
 * Called when a viewer joins. Broadcaster creates a unique
 * RTCPeerConnection for each viewer (mesh topology for simplicity).
 *
 * SDP OFFER PROCESS:
 * 1. Create RTCPeerConnection with STUN config
 * 2. Add local media tracks (video + audio)
 * 3. createOffer() → generates SDP with codec preferences
 * 4. setLocalDescription() → starts ICE candidate gathering
 * 5. Send SDP offer to viewer via signaling server (TCP)
 */
async function createOfferForViewer(viewerId) {
  const pc = createPeerConnection(viewerId, "broadcaster");
  state.peerConnections[viewerId] = pc;

  // Add all local media tracks to this peer connection
  state.localStream.getTracks().forEach((track) => {
    pc.addTrack(track, state.localStream);
  });

  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    console.log(`[WebRTC] Sending SDP offer to viewer ${viewerId}`);

    // Relay SDP Offer through signaling server (TCP) to the viewer
    state.socket.emit("offer", { targetId: viewerId, sdp: pc.localDescription });
  } catch (err) {
    console.error("[WebRTC] Error creating offer:", err);
  }
}

// ─── VIEWER: Handle Incoming SDP Offer ───────────────────────
/**
 * Viewer receives broadcaster's SDP Offer.
 * Must create an RTCPeerConnection, set the remote description,
 * then generate an SDP Answer.
 */
async function handleOffer(sdp, broadcasterId) {
  if (state.role !== "viewer") return;
  state.broadcasterId = broadcasterId;

  // Create viewer's peer connection
  state.peerConnection = createPeerConnection(broadcasterId, "viewer");

  try {
    // Set broadcaster's SDP as the remote description
    await state.peerConnection.setRemoteDescription(new RTCSessionDescription(sdp));

    // Create SDP Answer (confirms codec/media params)
    const answer = await state.peerConnection.createAnswer();
    await state.peerConnection.setLocalDescription(answer);

    console.log("[WebRTC] Sending SDP answer to broadcaster");
    // Relay SDP Answer back to broadcaster via signaling server
    state.socket.emit("answer", { targetId: broadcasterId, sdp: state.peerConnection.localDescription });
  } catch (err) {
    console.error("[WebRTC] Error handling offer:", err);
  }
}

// ─── BROADCASTER: Handle Incoming SDP Answer ─────────────────
async function handleAnswer(sdp, viewerId) {
  if (state.role !== "broadcaster") return;
  const pc = state.peerConnections[viewerId];
  if (!pc) return;

  try {
    await pc.setRemoteDescription(new RTCSessionDescription(sdp));
    console.log(`[WebRTC] SDP answer set for viewer ${viewerId} — ICE will now proceed`);
  } catch (err) {
    console.error("[WebRTC] Error handling answer:", err);
  }
}

// ─── ICE Candidate Handling ───────────────────────────────────
/**
 * Trickle ICE: Candidates are sent as they are discovered (not
 * waiting for all to be gathered). Improves connection speed.
 *
 * This function adds a received ICE candidate to the appropriate
 * RTCPeerConnection. The WebRTC engine will check connectivity
 * with each candidate and pick the best working pair.
 */
async function addIceCandidate(candidate, senderId) {
  try {
    let pc;
    if (state.role === "broadcaster") {
      pc = state.peerConnections[senderId];
    } else {
      pc = state.peerConnection;
    }
    if (pc && candidate) {
      await pc.addIceCandidate(new RTCIceCandidate(candidate));
    }
  } catch (err) {
    console.error("[ICE] Error adding candidate:", err);
  }
}

// ─── Create RTCPeerConnection ─────────────────────────────────
/**
 * Factory function — creates and configures a WebRTC peer connection.
 * Sets up all the event handlers for the ICE/DTLS/media lifecycle.
 *
 * PROTOCOL STACK for this connection:
 *   Application (Video frames)
 *   → RTP  (Real-time Transport Protocol — media packets)
 *   → SRTP (Secure RTP — encrypted by DTLS handshake)
 *   → UDP  (User Datagram Protocol — low latency, no retransmit)
 *   → IP   (Internet Protocol — routing)
 *   → Physical / WiFi / Ethernet
 */
function createPeerConnection(peerId, role) {
  const pc = new RTCPeerConnection(ICE_SERVERS);

  // ── ICE: Candidate gathered → send to remote peer via server ──
  /**
   * When the browser discovers a new network path (ICE candidate),
   * we relay it through the signaling server so the remote peer
   * can try connecting to us via that path.
   */
  pc.onicecandidate = (event) => {
    if (event.candidate) {
      state.socket.emit("ice-candidate", {
        targetId: peerId,
        candidate: event.candidate,
      });
    }
  };

  // ── ICE: Connection state changes ─────────────────────────
  pc.oniceconnectionstatechange = () => {
    console.log(`[ICE] State → ${pc.iceConnectionState} (peer: ${peerId})`);
    updateIceState(pc.iceConnectionState, role);

    if (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") {
      showToast(role === "viewer" ? "Stream connected!" : "Viewer connected!");
      if (role === "viewer") {
        document.getElementById("stream-placeholder").classList.add("hidden");
        document.getElementById("vw-status").textContent = "Connected";
        document.getElementById("vw-status").classList.add("connected");
      }
    }
    if (pc.iceConnectionState === "failed") {
      showToast("Connection failed — check network or STUN config");
    }
    if (pc.iceConnectionState === "disconnected") {
      showToast("Peer disconnected");
    }
  };

  // ── ICE: Gathering state ───────────────────────────────────
  pc.onicegatheringstatechange = () => {
    console.log(`[ICE] Gathering state: ${pc.iceGatheringState}`);
  };

  // ── Connection state (DTLS + ICE combined) ────────────────
  pc.onconnectionstatechange = () => {
    console.log(`[WebRTC] Connection state → ${pc.connectionState}`);
    updateConnState(pc.connectionState, role);
  };

  // ── VIEWER: Receive remote stream ─────────────────────────
  /**
   * ontrack fires when the broadcaster's media tracks arrive.
   * This is the moment video starts playing on the viewer's side.
   * At this point, RTP packets carrying video frames are arriving
   * directly from the broadcaster's browser over UDP.
   */
  pc.ontrack = (event) => {
    if (role === "viewer") {
      console.log("[WebRTC] Remote track received:", event.track.kind);
      const remoteVideo = document.getElementById("remote-video");
      if (!remoteVideo.srcObject) {
        remoteVideo.srcObject = event.streams[0];
        remoteVideo.play().catch(console.error);
      }
    }
  };

  return pc;
}

// ─── VIEWER: Join a Stream ────────────────────────────────────
async function joinStream(roomIdOverride = null, viewerNameOverride = null) {
  const roomId = roomIdOverride ||
    document.getElementById("room-id-input").value.trim().toUpperCase();
  const viewerName = viewerNameOverride ||
    document.getElementById("viewer-name").value.trim() || "Viewer";

  if (!roomId) {
    showToast("Please enter a Room ID");
    return;
  }

  connectSocket();
  state.role = "viewer";

  state.socket.emit("join-room", { roomId, viewerName }, ({ success, broadcasterId, error }) => {
    if (!success) {
      showToast(`Error: ${error}`);
      return;
    }
    state.roomId = roomId;
    state.broadcasterId = broadcasterId;

    // Update viewer UI
    document.getElementById("vw-room-id").textContent = roomId;
    document.getElementById("stream-label").textContent = `Room ${roomId}`;
    // Show broadcaster name from active room list (if available)
    const bcNameEl = document.getElementById("vw-broadcaster");
    if (bcNameEl) bcNameEl.textContent = "Connected";

    showView("viewer");
    showToast(`Joined room ${roomId} — waiting for stream…`);
  });
}

// ─── End Broadcast ────────────────────────────────────────────
function endBroadcast() {
  if (confirm("End the live stream for all viewers?")) {
    cleanup();
    state.socket?.emit("leave-room");
    showView("lobby");
    loadRooms();
    showToast("Stream ended.");
  }
}

// ─── Navigate Back to Lobby ───────────────────────────────────
function goBack() {
  if (state.role === "broadcaster") {
    if (!confirm("End the live stream?")) return;
    state.socket?.emit("leave-room");
  } else {
    state.socket?.emit("leave-room");
  }
  cleanup();
  showView("lobby");
  loadRooms();
}

// ─── Cleanup All WebRTC State ─────────────────────────────────
function cleanup() {
  // Stop local media tracks
  state.localStream?.getTracks().forEach((t) => t.stop());
  state.localStream = null;

  // Close all peer connections (broadcaster)
  for (const id in state.peerConnections) {
    state.peerConnections[id].close();
  }
  state.peerConnections = {};

  // Close viewer's peer connection
  state.peerConnection?.close();
  state.peerConnection = null;

  // Clear video elements
  const localVid = document.getElementById("local-video");
  const remoteVid = document.getElementById("remote-video");
  if (localVid) localVid.srcObject = null;
  if (remoteVid) remoteVid.srcObject = null;

  // Reset state
  state.roomId = null;
  state.role = null;
  state.viewerCount = 0;

  // Reset viewer UI elements
  document.getElementById("stream-placeholder")?.classList.remove("hidden");
  document.getElementById("viewers-list").innerHTML =
    '<div class="empty-viewers">No viewers yet</div>';
}

// ─── Close Single Viewer Connection ──────────────────────────
function closeViewerConnection(viewerId) {
  const pc = state.peerConnections[viewerId];
  if (pc) {
    pc.close();
    delete state.peerConnections[viewerId];
  }
}

// ─── UI: Room List ────────────────────────────────────────────
async function loadRooms() {
  try {
    const res = await fetch("/api/rooms");
    const rooms = await res.json();
    renderRoomList(rooms);
  } catch (e) {
    console.error("Failed to load rooms:", e);
  }
}

function renderRoomList(rooms) {
  const container = document.getElementById("active-rooms-list");
  if (!rooms || rooms.length === 0) {
    container.innerHTML = '<div class="rooms-placeholder">No active streams right now.</div>';
    return;
  }

  container.innerHTML = rooms
    .map(
      (room) => `
    <div class="room-item">
      <div class="room-item-info">
        <div class="room-item-name">📡 ${escapeHtml(room.broadcasterName)}</div>
        <div class="room-item-meta">Room: ${room.id} · ${room.viewerCount} viewer${room.viewerCount !== 1 ? "s" : ""}</div>
      </div>
      <button class="join-btn-mini" onclick="quickJoin('${room.id}')">Watch</button>
    </div>`
    )
    .join("");
}

function quickJoin(roomId) {
  const viewerName = document.getElementById("viewer-name").value.trim() || "Viewer";
  document.getElementById("room-id-input").value = roomId;
  joinStream(roomId, viewerName);
}

function refreshRooms() {
  loadRooms();
  showToast("Room list refreshed");
}

// ─── UI: Viewers List (Broadcaster) ──────────────────────────
const viewerNames = {}; // Track viewerId → name locally

function addViewerToList(viewerId, viewerName) {
  viewerNames[viewerId] = viewerName;
  const list = document.getElementById("viewers-list");
  const empty = list.querySelector(".empty-viewers");
  if (empty) empty.remove();

  const el = document.createElement("div");
  el.className = "viewer-entry";
  el.id = `viewer-${viewerId}`;
  el.innerHTML = `<div class="viewer-dot"></div><span>${escapeHtml(viewerName)}</span>`;
  list.appendChild(el);
}

function removeViewerFromList(viewerId) {
  const el = document.getElementById(`viewer-${viewerId}`);
  if (el) el.remove();
  delete viewerNames[viewerId];
  if (document.getElementById("viewers-list").children.length === 0) {
    document.getElementById("viewers-list").innerHTML =
      '<div class="empty-viewers">No viewers yet</div>';
  }
}

// ─── UI: Status Updates ───────────────────────────────────────
function updateViewerCountDisplay(count) {
  const bcCount = document.getElementById("bc-viewer-count");
  const vwCount = document.getElementById("vw-viewer-count");
  const bcBadge = document.getElementById("bc-viewer-badge");
  const vwBadge = document.getElementById("vw-viewer-badge");

  if (bcCount) bcCount.textContent = count;
  if (vwCount) vwCount.textContent = count;
  if (bcBadge) bcBadge.textContent = `${count} viewer${count !== 1 ? "s" : ""}`;
  if (vwBadge) vwBadge.textContent = `${count} viewer${count !== 1 ? "s" : ""}`;
}

function updateIceState(iceState, role) {
  const id = role === "viewer" ? "vw-ice-state" : "ice-state";
  const el = document.getElementById(id);
  if (el) el.textContent = iceState;
}

function updateConnState(connState, role) {
  const id = role === "viewer" ? "vw-ice-state" : "conn-state";
  const el = document.getElementById(id);
  if (el) el.textContent = connState;
}

// ─── Utility: Copy Room ID ────────────────────────────────────
function copyRoomId() {
  if (state.roomId) {
    navigator.clipboard.writeText(state.roomId).then(() => {
      showToast(`Room ID "${state.roomId}" copied to clipboard`);
    });
  }
}

// ─── Utility: Toast Notification ─────────────────────────────
function showToast(message, duration = 3000) {
  const toast = document.getElementById("toast");
  toast.textContent = message;
  toast.classList.add("show");
  setTimeout(() => toast.classList.remove("show"), duration);
}

// ─── Utility: Escape HTML ─────────────────────────────────────
function escapeHtml(str) {
  const d = document.createElement("div");
  d.textContent = str;
  return d.innerHTML;
}

// ─── Init ─────────────────────────────────────────────────────
document.addEventListener("DOMContentLoaded", () => {
  loadRooms();

  // Allow pressing Enter in Room ID input
  document.getElementById("room-id-input")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") joinStream();
  });

  // Auto-uppercase Room ID as typed
  document.getElementById("room-id-input")?.addEventListener("input", (e) => {
    e.target.value = e.target.value.toUpperCase();
  });

  // Allow pressing Enter in broadcaster name
  document.getElementById("broadcaster-name")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") startBroadcast();
  });
});

/**
 * ============================================================
 * FILE: server/index.js
 * PURPOSE: Main signaling server for WebRTC peer-to-peer setup
 *
 * NETWORKING CONCEPTS DEMONSTRATED:
 * - Client-Server Architecture: This server acts as the central
 *   signaling hub. It does NOT carry media data — only control
 *   messages (offer, answer, ICE candidates) between peers.
 * - TCP/IP: Socket.io runs over TCP (via HTTP), ensuring reliable
 *   delivery of signaling messages.
 * - WebRTC Signaling: WebRTC peers need to exchange SDP (Session
 *   Description Protocol) offers/answers and ICE candidates BEFORE
 *   they can communicate directly. This server facilitates that.
 * - Room-based multicast: One broadcaster, many viewers per room.
 * ============================================================
 */

const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const cors = require("cors");
const path = require("path");
const { v4: uuidv4 } = require("uuid");

const app = express();
const server = http.createServer(app);

// ─── Socket.io Setup ────────────────────────────────────────
// Socket.io uses WebSocket (upgraded from HTTP) for full-duplex
// TCP communication. This is the signaling channel.
const io = new Server(server, {
  cors: {
    origin: "*", // Allow all origins for local demo
    methods: ["GET", "POST"],
  },
});

// ─── Express Middleware ──────────────────────────────────────
app.use(cors());
app.use(express.json());

// Serve the frontend static files (HTML, CSS, JS)
app.use(express.static(path.join(__dirname, "../public")));

// ─── In-Memory Room Registry ─────────────────────────────────
/**
 * rooms: Map<roomId, RoomInfo>
 * RoomInfo = {
 *   id: string,
 *   broadcasterId: string | null,   // socket.id of the broadcaster
 *   broadcasterName: string,
 *   viewers: Map<socketId, viewerName>,
 *   createdAt: Date
 * }
 * No database needed — all state lives in server memory for this demo.
 */
const rooms = new Map();

// ─── REST API: List Active Rooms ─────────────────────────────
/**
 * GET /api/rooms
 * Returns a list of rooms that currently have an active broadcaster.
 * Clients poll or call this to discover joinable streams.
 */
app.get("/api/rooms", (req, res) => {
  const activeRooms = [];
  for (const [id, room] of rooms.entries()) {
    if (room.broadcasterId) {
      activeRooms.push({
        id,
        broadcasterName: room.broadcasterName,
        viewerCount: room.viewers.size,
        createdAt: room.createdAt,
      });
    }
  }
  res.json(activeRooms);
});

// ─── REST API: Health Check ──────────────────────────────────
app.get("/api/health", (req, res) => {
  res.json({
    status: "ok",
    rooms: rooms.size,
    uptime: process.uptime(),
  });
});

// Serve index.html for any unmatched route (SPA fallback)
app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "../public/index.html"));
});

// ─── Socket.io Signaling Logic ───────────────────────────────
io.on("connection", (socket) => {
  console.log(`[CONNECT] Socket connected: ${socket.id}`);

  // ── Event: Create Room (Broadcaster) ──────────────────────
  /**
   * The broadcaster creates a room and waits for viewers.
   * SIGNALING STEP 1: Room creation & registration.
   */
  socket.on("create-room", ({ broadcasterName }, callback) => {
    const roomId = uuidv4().split("-")[0].toUpperCase(); // Short 8-char ID

    const room = {
      id: roomId,
      broadcasterId: socket.id,
      broadcasterName: broadcasterName || "Broadcaster",
      viewers: new Map(),
      createdAt: new Date(),
    };

    rooms.set(roomId, room);
    socket.join(roomId); // Socket.io room — groups sockets for multicast
    socket.roomId = roomId;
    socket.role = "broadcaster";
    socket.userName = broadcasterName;

    console.log(`[ROOM] Created room ${roomId} by ${broadcasterName}`);

    callback({ success: true, roomId });

    // Broadcast updated room list to everyone (lobby update)
    io.emit("rooms-updated", getRoomList());
  });

  // ── Event: Join Room (Viewer) ──────────────────────────────
  /**
   * A viewer joins an existing room.
   * Server notifies the broadcaster so it can initiate the WebRTC
   * offer/answer handshake with this specific viewer.
   * SIGNALING STEP 2: Viewer registration.
   */
  socket.on("join-room", ({ roomId, viewerName }, callback) => {
    const room = rooms.get(roomId);

    if (!room) {
      return callback({ success: false, error: "Room not found" });
    }
    if (!room.broadcasterId) {
      return callback({ success: false, error: "No active broadcaster in this room" });
    }

    room.viewers.set(socket.id, viewerName || "Viewer");
    socket.join(roomId);
    socket.roomId = roomId;
    socket.role = "viewer";
    socket.userName = viewerName;

    console.log(`[JOIN] ${viewerName} joined room ${roomId} (${room.viewers.size} viewers)`);

    callback({ success: true, broadcasterId: room.broadcasterId });

    // Tell the broadcaster: "new viewer wants to watch — initiate WebRTC with them"
    socket.to(room.broadcasterId).emit("viewer-joined", {
      viewerId: socket.id,
      viewerName: viewerName || "Viewer",
    });

    // Update viewer count for everyone in the room
    io.to(roomId).emit("viewer-count", room.viewers.size);
    io.emit("rooms-updated", getRoomList());
  });

  // ── WebRTC Signaling: SDP Offer ───────────────────────────
  /**
   * NETWORKING: SDP (Session Description Protocol) — RFC 4566
   * The broadcaster sends an SDP Offer describing its media
   * capabilities (codecs, resolution, bandwidth) to a specific viewer.
   * This travels over TCP (Socket.io) through this server.
   * SIGNALING STEP 3a: Offer relay.
   */
  socket.on("offer", ({ targetId, sdp }) => {
    console.log(`[SDP] Offer from ${socket.id} → ${targetId}`);
    socket.to(targetId).emit("offer", {
      sdp,
      senderId: socket.id,
    });
  });

  // ── WebRTC Signaling: SDP Answer ──────────────────────────
  /**
   * The viewer responds with an SDP Answer confirming media params.
   * SIGNALING STEP 3b: Answer relay.
   */
  socket.on("answer", ({ targetId, sdp }) => {
    console.log(`[SDP] Answer from ${socket.id} → ${targetId}`);
    socket.to(targetId).emit("answer", {
      sdp,
      senderId: socket.id,
    });
  });

  // ── WebRTC Signaling: ICE Candidates ─────────────────────
  /**
   * NETWORKING: ICE (Interactive Connectivity Establishment) — RFC 8445
   * ICE candidates describe possible network paths to reach a peer
   * (local IP, reflexive/NAT IP via STUN, relay via TURN).
   * Both peers exchange candidates; the best pair is selected for
   * the actual UDP media stream.
   * SIGNALING STEP 4: ICE candidate relay (Trickle ICE).
   */
  socket.on("ice-candidate", ({ targetId, candidate }) => {
    socket.to(targetId).emit("ice-candidate", {
      candidate,
      senderId: socket.id,
    });
  });

  // ── Event: Disconnect ─────────────────────────────────────
  /**
   * Graceful disconnect handling.
   * - If broadcaster leaves → close the room, notify all viewers.
   * - If viewer leaves → update viewer count, notify broadcaster.
   */
  socket.on("disconnect", () => {
    console.log(`[DISCONNECT] Socket disconnected: ${socket.id} (role: ${socket.role})`);
    const roomId = socket.roomId;
    if (!roomId) return;

    const room = rooms.get(roomId);
    if (!room) return;

    if (socket.role === "broadcaster") {
      // Broadcaster left — end the stream for all viewers
      console.log(`[ROOM] Broadcaster left room ${roomId} — closing room`);
      io.to(roomId).emit("broadcast-ended", {
        message: "The broadcaster has ended the stream.",
      });
      rooms.delete(roomId);
    } else if (socket.role === "viewer") {
      // Viewer left — clean up their entry
      room.viewers.delete(socket.id);
      // Notify broadcaster to clean up RTCPeerConnection for this viewer
      if (room.broadcasterId) {
        socket.to(room.broadcasterId).emit("viewer-left", {
          viewerId: socket.id,
        });
      }
      io.to(roomId).emit("viewer-count", room.viewers.size);
      console.log(`[ROOM] Viewer left room ${roomId} (${room.viewers.size} remaining)`);
    }

    io.emit("rooms-updated", getRoomList());
  });

  // ── Event: Manual leave ───────────────────────────────────
  socket.on("leave-room", () => {
    // Trigger disconnect cleanup logic manually
    socket.disconnect();
  });
});

// ─── Helper: Build Room List for Clients ─────────────────────
function getRoomList() {
  const list = [];
  for (const [id, room] of rooms.entries()) {
    if (room.broadcasterId) {
      list.push({
        id,
        broadcasterName: room.broadcasterName,
        viewerCount: room.viewers.size,
        createdAt: room.createdAt,
      });
    }
  }
  return list;
}

// ─── Start Server ─────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log("╔════════════════════════════════════════════════╗");
  console.log("║  WebRTC Live Streaming — DCCN Project          ║");
  console.log(`║  Signaling Server running on port ${PORT}         ║`);
  console.log(`║  Open: http://localhost:${PORT}                   ║`);
  console.log("╚════════════════════════════════════════════════╝");
});

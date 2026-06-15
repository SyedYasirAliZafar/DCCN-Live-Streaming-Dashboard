# 🎥 Real-Time Live Video Streaming System Using WebRTC
### DCCN (Data Communication and Computer Networks) — University Project

---

## 📁 Project Folder Structure

```
webrtc-streaming/
│
├── package.json              ← Node.js project config & dependencies
│
├── server/
│   └── index.js              ← Signaling server (Node.js + Express + Socket.io)
│
└── public/                   ← Frontend static files (served by Express)
    ├── index.html            ← Single-page application (Lobby + Broadcast + Viewer views)
    ├── css/
    │   └── style.css         ← Complete dark-themed UI stylesheet
    └── js/
        └── app.js            ← WebRTC client logic (broadcaster + viewer)
```

---

## 📋 File Descriptions

| File | Role | Networking Layer |
|------|------|-----------------|
| `server/index.js` | Signaling server — relays SDP & ICE via Socket.io | TCP / HTTP / WebSocket |
| `public/index.html` | UI shell with three views (lobby, broadcast, viewer) | Application Layer |
| `public/css/style.css` | Styles only — no networking | — |
| `public/js/app.js` | WebRTC peer logic — media capture, SDP exchange, ICE | WebRTC / UDP / RTP |

---

## 🌐 Networking Concepts Demonstrated

### 1. TCP/IP (Transmission Control Protocol / Internet Protocol)
**Where used:** Signaling channel (Socket.io / HTTP)

TCP provides **reliable, ordered, connection-oriented** delivery. Every Socket.io message (SDP offers, answers, ICE candidates) is guaranteed to arrive in order. This is important for signaling — a dropped SDP offer would break the entire handshake.

- HTTP runs on top of TCP
- Socket.io uses WebSocket (also TCP) after the HTTP upgrade
- TCP adds ~20-byte header with sequence numbers, ACKs, and checksums

### 2. UDP (User Datagram Protocol)
**Where used:** WebRTC media transport (RTP packets)

UDP is **connectionless, unreliable, low-latency**. WebRTC deliberately uses UDP for video because:
- A dropped video frame is better than waiting for retransmission
- Retransmitting old frames wastes bandwidth on stale data
- UDP latency is far lower than TCP for streaming

WebRTC uses SRTP (Secure RTP) over UDP for all media.

### 3. HTTP/HTTPS (HyperText Transfer Protocol)
**Where used:** Initial page load, REST API (`GET /api/rooms`)

- Browser fetches `index.html`, `style.css`, `app.js` via HTTP GET
- `/api/rooms` endpoint returns JSON list of active streams
- Socket.io starts with an HTTP handshake, then upgrades to WebSocket

### 4. WebRTC (Web Real-Time Communication)
**Where used:** The entire peer-to-peer video pipeline

WebRTC is a browser standard (RFC 7742) for real-time media between peers. It includes:
- **MediaStream API** — capture camera/microphone
- **RTCPeerConnection** — manage the P2P connection
- **RTCDataChannel** — optional data transfer (not used here)

**WebRTC does NOT send video through the server.** After the signaling phase, video flows **directly** browser-to-browser.

### 5. SDP (Session Description Protocol) — RFC 4566
**Where used:** `createOffer()` and `createAnswer()` in `app.js`

SDP is a text format describing a media session:
```
v=0
o=- 1234567890 2 IN IP4 127.0.0.1
m=video 9 UDP/TLS/RTP/SAVPF 96 97
a=rtpmap:96 VP8/90000
a=fmtp:97 level-asymmetry-allowed=1
a=sendrecv
```
It negotiates codecs (VP8, H.264), resolution, bitrate, and transport parameters.

### 6. ICE (Interactive Connectivity Establishment) — RFC 8445
**Where used:** `onicecandidate` event in `app.js`

ICE finds the best network path between two peers:
1. **Host candidates** — local IP addresses (work on same LAN)
2. **Server-reflexive (srflx)** — public IP discovered via STUN
3. **Relay candidates** — TURN server relay (fallback, not configured here)

ICE tries all candidate pairs and picks the lowest-latency working path.

### 7. STUN (Session Traversal Utilities for NAT) — RFC 5389
**Where used:** `ICE_SERVERS` config in `app.js`

```
Configured: stun:stun.l.google.com:19302
```

**Problem:** Most browsers are behind NAT. Their private IP (e.g., `192.168.1.5`) is unreachable from outside the LAN.

**STUN solution:**
```
Browser ──── UDP Binding Request ──► Google STUN Server
Browser ◄─── "Your public IP is 203.0.113.42:54321" ──
Browser shares 203.0.113.42:54321 with peer via signaling
Peer connects directly to 203.0.113.42:54321 (UDP hole-punch)
```

For a local demo (both browsers on same WiFi), host candidates work without STUN. STUN is essential for cross-network usage.

### 8. RTP/RTCP (Real-time Transport Protocol / RTP Control Protocol) — RFC 3550
**Where used:** Automatically by WebRTC engine under the hood

- **RTP** carries the actual audio/video payload. Each packet includes:
  - Sequence number (detect packet loss)
  - Timestamp (for synchronization)
  - SSRC (identifies the media source)
  - Payload type (codec identifier, e.g. VP8=96)

- **RTCP** is the companion control protocol:
  - Sends Receiver Reports (RR) — packet loss stats, jitter
  - Sends Sender Reports (SR) — bytes/packets sent
  - Enables adaptive bitrate — if loss is high, reduce quality

### 9. Client-Server Architecture
**Where used:** Signaling server in `server/index.js`

This project uses a **hybrid architecture**:
- **Centralized** for signaling: server stores room state, relays messages
- **P2P (peer-to-peer)** for media: video flows directly between browsers

The server is a "thin" signaling relay — it never touches the video data.

### 10. Packet Transmission & Bandwidth
Video at 720p/30fps with VP8 encoding typically uses **500 Kbps – 2 Mbps**.

With N viewers, the broadcaster must upload N × bitrate (no server relay). This is a known limitation of mesh WebRTC — a real-world system would use SFU (Selective Forwarding Unit).

### 11. Latency in WebRTC
WebRTC over UDP achieves **< 100ms end-to-end latency** on a LAN:
- Encoding delay: ~15ms (hardware encoder)
- Network propagation: <1ms (local WiFi)
- Jitter buffer: 30-80ms (smooths out arrival variation)
- Decoding: ~5ms
- Total: **~50-100ms** (vs 5-30 seconds for HLS streaming)

### 12. Real-Time Communication Protocol Stack

```
┌─────────────────────────────────────────────────────┐
│              Application (Browser JavaScript)        │
├─────────────────────────────────────────────────────┤
│   WebRTC API (getUserMedia, RTCPeerConnection)       │
├───────────────────────┬─────────────────────────────┤
│  Signaling (Socket.io)│  Media (SRTP/RTP)           │
├───────────────────────┤                             │
│  WebSocket / HTTP     │  DTLS (key exchange)        │
├───────────────────────┼─────────────────────────────┤
│       TCP             │           UDP               │
├───────────────────────┴─────────────────────────────┤
│                    IP (IPv4/IPv6)                    │
├─────────────────────────────────────────────────────┤
│          Ethernet / WiFi (802.11)                   │
└─────────────────────────────────────────────────────┘
```

---

## 🔄 Signaling Flow Diagram

```
BROADCASTER                  SERVER                   VIEWER
     │                          │                        │
     │── create-room ──────────►│                        │
     │◄─ { roomId: "A3F9B2" } ─│                        │
     │                          │◄─── join-room ─────────│
     │◄─ viewer-joined ─────────│                        │
     │                          │                        │
     │── createOffer() ─────────────────────────────────►│
     │        (SDP via server, TCP)                      │
     │                          │          createAnswer()│
     │◄─────────────────────────────────── SDP answer ───│
     │                          │                        │
     │══ ICE candidates ════════════════ ICE candidates ═│
     │        (via server, TCP)                          │
     │                          │                        │
     │════════════ P2P VIDEO via RTP/UDP ════════════════│
     │        (direct, server NOT involved)              │
```

---

## ⚙️ Setup and Execution Instructions

### Prerequisites
- **Node.js** v16 or higher — [Download](https://nodejs.org)
- A modern browser: Chrome 90+, Firefox 88+, or Edge 90+
- Two browser tabs (or two devices on the same WiFi)

### Step 1 — Install Dependencies
```bash
cd webrtc-streaming
npm install
```
This installs: `express`, `socket.io`, `cors`, `uuid`

### Step 2 — Start the Server
```bash
npm start
```
You should see:
```
╔════════════════════════════════════════════════╗
║  WebRTC Live Streaming — DCCN Project          ║
║  Signaling Server running on port 3000         ║
║  Open: http://localhost:3000                   ║
╚════════════════════════════════════════════════╝
```

### Step 3 — Open the Application

**Same computer (two browser tabs):**
```
Tab 1: http://localhost:3000  → Click "Go Live"
Tab 2: http://localhost:3000  → Enter Room ID → Click "Join Stream"
```

**Two devices on same WiFi:**
```
Find your computer's local IP: ipconfig (Windows) or ifconfig/ip a (Mac/Linux)
Device 1 (broadcaster): http://192.168.x.x:3000 → Go Live
Device 2 (viewer):      http://192.168.x.x:3000 → Join with Room ID
```

### Step 4 — Demo Flow
1. **Broadcaster** enters name → clicks "Start Broadcasting"
2. Browser prompts for camera/mic permission → **Allow**
3. Room ID appears (e.g., `A3F9B2`) — share this with viewers
4. **Viewer** enters name + Room ID → clicks "Join Stream"
5. Video appears within 1-3 seconds
6. Multiple viewers can join the same Room ID simultaneously

### Step 5 — Observe the Network
Open Chrome DevTools → **chrome://webrtc-internals** to see:
- ICE candidate pairs and which one is selected
- RTP statistics (packets sent/received, bitrate, packet loss)
- RTCP reports (jitter, round-trip time)

---

## 🧪 Testing Scenarios

| Scenario | Steps | Expected Result |
|----------|-------|-----------------|
| Basic stream | 1 broadcaster, 1 viewer | Video plays in ~2s |
| Multiple viewers | 1 broadcaster, 3 viewers | All see the stream |
| Viewer disconnect | Close viewer tab | Broadcaster's viewers list updates |
| Broadcaster disconnect | Close broadcaster tab | All viewers see "Stream ended" |
| No camera permission | Deny camera access | Toast error message |
| Invalid room ID | Enter wrong room ID | Error toast "Room not found" |

---

## 🔒 Security Notes

- **DTLS-SRTP**: WebRTC encrypts all media automatically. Video cannot be intercepted in transit.
- **No TURN server**: This demo works on LAN but may fail across different networks/ISPs without a TURN relay.
- **Production**: Use HTTPS (required by browsers for `getUserMedia` on non-localhost).

---

## 📚 References

- WebRTC RFC: https://tools.ietf.org/html/rfc7742
- ICE RFC: https://tools.ietf.org/html/rfc8445
- STUN RFC: https://tools.ietf.org/html/rfc5389
- RTP RFC: https://tools.ietf.org/html/rfc3550
- SDP RFC: https://tools.ietf.org/html/rfc4566
- WebRTC.org: https://webrtc.org
- MDN RTCPeerConnection: https://developer.mozilla.org/en-US/docs/Web/API/RTCPeerConnection

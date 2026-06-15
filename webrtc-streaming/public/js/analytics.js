/**
 * ============================================================
 * FILE: public/js/analytics.js
 * PURPOSE: Real-time WebRTC analytics engine.
 *
 * This file is loaded AFTER app.js and augments the existing
 * application WITHOUT modifying any existing functions.
 * It hooks into the WebRTC peer connections created by app.js
 * through the shared `state` object.
 *
 * HOW getStats() WORKS:
 * RTCPeerConnection.getStats() returns a Promise<RTCStatsReport>
 * containing a Map of RTCStats objects. Each object has a `type`
 * field that determines what metrics are available:
 *
 *   type: "outbound-rtp"   → sender stats (broadcaster)
 *     - bytesSent, packetsSent, framesSent, frameWidth, frameHeight
 *     - framesPerSecond, qualityLimitationReason
 *
 *   type: "inbound-rtp"    → receiver stats (viewer)
 *     - bytesReceived, packetsReceived, packetsLost
 *     - framesDecoded, framesDropped, frameWidth, frameHeight
 *     - jitter, framesPerSecond
 *
 *   type: "candidate-pair" → ICE connectivity
 *     - currentRoundTripTime (RTT in seconds)
 *     - availableOutgoingBitrate, availableIncomingBitrate
 *     - bytesSent, bytesReceived
 *
 *   type: "codec"          → codec in use
 *     - mimeType (e.g. "video/VP8", "video/H264")
 *     - clockRate, payloadType
 *
 * ─── DCCN NETWORKING CONCEPTS ────────────────────────────
 * RTT (Round-Trip Time):
 *   Measured via RTCP STUN Binding Requests embedded in the
 *   RTP stream. The sender records the send time in an RTCP SR
 *   (Sender Report), the receiver echoes it in an RTCP RR
 *   (Receiver Report), and the sender computes RTT when it
 *   arrives back. RTT directly indicates network latency.
 *
 * Packet Loss:
 *   RTP uses sequence numbers. The receiver detects gaps and
 *   reports them in RTCP RR. High packet loss on UDP means
 *   video artifacts (blocks, freezes) since UDP does NOT
 *   retransmit (unlike TCP).
 *
 * Jitter:
 *   Variation in packet inter-arrival time. WebRTC maintains
 *   a jitter buffer (adaptive delay) to smooth playback.
 *   Excessive jitter overflows the buffer → glitches.
 *
 * Available Bitrate:
 *   Estimated by Google's Congestion Control (GCC) algorithm.
 *   Uses packet loss and delay signals to estimate max safe
 *   bitrate. WebRTC auto-adapts encoding quality to this.
 * ============================================================
 */

"use strict";

// ─── Analytics Configuration ──────────────────────────────────
const ANALYTICS_CONFIG = {
  // How often to poll getStats() — 1000ms = every second
  POLL_INTERVAL_MS: 1000,

  // Rolling window for charts (60 data points = 60 seconds)
  CHART_WINDOW: 60,

  // Warning thresholds (triggers alert pills)
  THRESHOLDS: {
    FPS_LOW:         20,    // fps  — below this: choppy video
    PACKET_LOSS_HIGH: 5,    // %    — above this: visible artifacts
    LATENCY_HIGH:    250,   // ms   — above this: noticeable lag
    BITRATE_LOW:     300,   // Kbps — below this: very low quality
    QUALITY_LOW:     60,    // /100 — below this: poor experience
  },

  // Quality score weights (must sum to 1.0)
  QUALITY_WEIGHTS: {
    BITRATE:     0.40,
    FPS:         0.30,
    PACKET_LOSS: 0.20,
    JITTER:      0.10,
  },
};

// ─── Analytics State ──────────────────────────────────────────
const analyticsState = {
  pollTimer: null,           // setInterval handle
  streamStartTime: null,     // Date when stream began

  // Previous stats snapshot (for computing deltas)
  prevStats: {
    bytesSent:     0,
    bytesReceived: 0,
    framesSent:    0,
    framesDecoded: 0,
    packetsSent:   0,
    packetsLost:   0,
  },

  // Charts (Chart.js instances)
  charts: {},
};

// ─── Chart.js Defaults ────────────────────────────────────────
/**
 * Configure Chart.js global defaults to match the dark theme.
 * This runs once when analytics.js loads.
 */
function setupChartDefaults() {
  if (typeof Chart === "undefined") {
    console.warn("[Analytics] Chart.js not loaded — charts disabled");
    return;
  }
  Chart.defaults.color = "#8892a8";
  Chart.defaults.font.family = "'JetBrains Mono', 'Fira Code', monospace";
  Chart.defaults.font.size = 10;
  Chart.defaults.animation = false; // Disable animation for real-time updates
}

// ─── Create a Single Line Chart ───────────────────────────────
/**
 * Factory: creates a Chart.js line chart on the given canvas.
 * @param {string} canvasId - DOM id of the <canvas> element
 * @param {string} label    - Dataset label
 * @param {string} color    - Line color (hex)
 * @returns {Chart|null}
 */
function createLineChart(canvasId, label, color) {
  if (typeof Chart === "undefined") return null;
  const canvas = document.getElementById(canvasId);
  if (!canvas) return null;

  const ctx = canvas.getContext("2d");

  return new Chart(ctx, {
    type: "line",
    data: {
      labels: Array(ANALYTICS_CONFIG.CHART_WINDOW).fill(""),
      datasets: [{
        label,
        data: Array(ANALYTICS_CONFIG.CHART_WINDOW).fill(null),
        borderColor: color,
        backgroundColor: color + "15",   // 15 = ~8% opacity hex
        borderWidth: 1.5,
        pointRadius: 0,                  // No dots — cleaner for real-time
        fill: true,
        tension: 0.3,                    // Smooth curves
      }],
    },
    options: {
      responsive: true,
      maintainAspectRatio: true,
      plugins: {
        legend: { display: false },
        tooltip: {
          enabled: true,
          mode: "index",
          intersect: false,
        },
      },
      scales: {
        x: {
          display: false,                // Hide x-axis labels (time)
          grid: { display: false },
        },
        y: {
          min: 0,
          grid: {
            color: "#1e2538",
            lineWidth: 1,
          },
          ticks: { maxTicksLimit: 4, color: "#505870" },
        },
      },
    },
  });
}

// ─── Push a Data Point to a Chart ────────────────────────────
/**
 * Appends a new value to the rolling chart window,
 * dropping the oldest point to maintain CHART_WINDOW length.
 */
function pushChartData(chart, value) {
  if (!chart) return;
  chart.data.datasets[0].data.push(value);
  chart.data.labels.push("");
  if (chart.data.datasets[0].data.length > ANALYTICS_CONFIG.CHART_WINDOW) {
    chart.data.datasets[0].data.shift();
    chart.data.labels.shift();
  }
  chart.update("none"); // "none" mode = update without animation
}

// ─── Initialize All Charts ────────────────────────────────────
function initCharts(prefix) {
  // Colors match the design system from style.css
  analyticsState.charts[`${prefix}-bitrate`] = createLineChart(`${prefix}-chart-bitrate`, "Bitrate",     "#4fc3f7");
  analyticsState.charts[`${prefix}-fps`]     = createLineChart(`${prefix}-chart-fps`,     "FPS",         "#43d9ad");
  analyticsState.charts[`${prefix}-loss`]    = createLineChart(`${prefix}-chart-loss`,    "Packet Loss", "#e63946");
  analyticsState.charts[`${prefix}-rtt`]     = createLineChart(`${prefix}-chart-rtt`,     "RTT",         "#f4c430");
  analyticsState.charts[`${prefix}-quality`] = createLineChart(`${prefix}-chart-quality`, "Quality",     "#7c3aed");

  // Broadcaster has "available bitrate", viewer has "jitter"
  if (prefix === "bc") {
    analyticsState.charts[`${prefix}-avail`] = createLineChart(`${prefix}-chart-avail`, "Avail Bitrate", "#fb923c");
  } else {
    analyticsState.charts[`${prefix}-jitter`] = createLineChart(`${prefix}-chart-jitter`, "Jitter", "#a78bfa");
  }
}

// ─── QUALITY SCORE CALCULATION ────────────────────────────────
/**
 * Computes a 0–100 "Picture Quality Score" from four metrics.
 *
 * Formula (per DCCN project spec):
 *   Q = 40% * bitrateScore + 30% * fpsScore + 20% * lossScore + 10% * jitterScore
 *
 * Each sub-score is normalized 0–100:
 *   bitrateScore: 0 at ≤0 Kbps, 100 at ≥2000 Kbps (good HD)
 *   fpsScore:     0 at ≤0 fps,  100 at ≥30 fps
 *   lossScore:    100 at 0% loss, 0 at ≥10% loss (inverted)
 *   jitterScore:  100 at 0ms jitter, 0 at ≥100ms jitter (inverted)
 *
 * @param {number} bitrateKbps
 * @param {number} fps
 * @param {number} packetLossPct
 * @param {number} jitterMs
 * @returns {number} 0–100
 */
function calcQualityScore(bitrateKbps, fps, packetLossPct, jitterMs) {
  const w = ANALYTICS_CONFIG.QUALITY_WEIGHTS;

  const bitrateScore = Math.min(100, (bitrateKbps / 2000) * 100);
  const fpsScore     = Math.min(100, (fps / 30) * 100);
  const lossScore    = Math.max(0, 100 - packetLossPct * 10);  // 10% loss → 0
  const jitterScore  = Math.max(0, 100 - jitterMs);             // 100ms jitter → 0

  const score = (
    w.BITRATE     * bitrateScore +
    w.FPS         * fpsScore +
    w.PACKET_LOSS * lossScore +
    w.JITTER      * jitterScore
  );

  return Math.round(Math.min(100, Math.max(0, score)));
}

/**
 * Returns the quality grade label and CSS class for a score.
 * Thresholds per DCCN project spec:
 *   90–100 → Excellent
 *   70–89  → Good
 *   50–69  → Fair
 *   <50    → Poor
 */
function qualityGrade(score) {
  if (score >= 90) return { label: "Excellent", cls: "excellent" };
  if (score >= 70) return { label: "Good",      cls: "good" };
  if (score >= 50) return { label: "Fair",      cls: "fair" };
  return               { label: "Poor",      cls: "poor" };
}

// ─── SIGNAL QUALITY CALCULATION ──────────────────────────────
/**
 * Computes a mobile-network-style signal quality (0–100%)
 * from RTT, packet loss, and jitter.
 *
 * Signal Quality = 40% RTT score + 40% Loss score + 20% Jitter score
 *
 * RTT score:    100 at 0ms,  0 at ≥300ms
 * Loss score:   100 at 0%,   0 at ≥10%
 * Jitter score: 100 at 0ms,  0 at ≥100ms
 *
 * Maps to 5 signal levels (like mobile bars):
 *   5 bars (Excellent)  ≥ 85%
 *   4 bars (Good)       ≥ 65%
 *   3 bars (Fair)       ≥ 45%
 *   2 bars (Poor)       ≥ 25%
 *   1 bar  (Very Poor)  < 25%
 *
 * @param {number} rttMs
 * @param {number} packetLossPct
 * @param {number} jitterMs
 * @returns {{ pct: number, level: string, bars: number, cssClass: string }}
 */
function calcSignalQuality(rttMs, packetLossPct, jitterMs) {
  const rttScore    = Math.max(0, 100 - (rttMs / 3));       // 300ms → 0
  const lossScore   = Math.max(0, 100 - packetLossPct * 10);
  const jitterScore = Math.max(0, 100 - jitterMs);

  const pct = Math.round(0.4 * rttScore + 0.4 * lossScore + 0.2 * jitterScore);

  let level, bars, cssClass;
  if (pct >= 85) { level = "Excellent"; bars = 5; cssClass = "sig-excellent"; }
  else if (pct >= 65) { level = "Good";      bars = 4; cssClass = "sig-good"; }
  else if (pct >= 45) { level = "Fair";      bars = 3; cssClass = "sig-fair"; }
  else if (pct >= 25) { level = "Poor";      bars = 2; cssClass = "sig-poor"; }
  else                { level = "Very Poor"; bars = 1; cssClass = "sig-verypoor"; }

  return { pct, level, bars, cssClass };
}

// ─── SET DOM VALUE (safe wrapper) ─────────────────────────────
function setVal(id, val) {
  const el = document.getElementById(id);
  if (el) el.textContent = val;
}

// ─── FORMAT HELPERS ───────────────────────────────────────────
function fmtBitrate(kbps) {
  if (kbps >= 1000) return (kbps / 1000).toFixed(2) + " Mbps";
  return kbps.toFixed(0);
}
function fmtBytes(bytes) {
  if (bytes >= 1e9) return (bytes / 1e9).toFixed(2) + " GB";
  if (bytes >= 1e6) return (bytes / 1e6).toFixed(2) + " MB";
  return (bytes / 1e3).toFixed(1) + " KB";
}
function fmtDuration(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return [h, m, s].map(n => String(n).padStart(2, "0")).join(":");
}

// ─── UPDATE SIGNAL BARS UI ────────────────────────────────────
function updateSignalBars(prefix, rttMs, lossPct, jitterMs) {
  const signal = calcSignalQuality(rttMs, lossPct, jitterMs);
  const barsEl = document.getElementById(`${prefix}-signal-bars`);
  if (barsEl) {
    // Remove all sig-* classes, add the correct one
    barsEl.className = `signal-bars-container ${signal.cssClass}`;
  }
  setVal(`${prefix}-signal-label`, signal.level);
  setVal(`${prefix}-signal-pct`, signal.pct + "%");
}

// ─── UPDATE QUALITY RING ──────────────────────────────────────
function updateQualityRing(prefix, score) {
  const circle = document.getElementById(`${prefix}-quality-circle`);
  if (circle) {
    const circumference = 201; // 2π × 32
    const offset = circumference - (score / 100) * circumference;
    circle.style.strokeDashoffset = offset;

    // Color the ring by grade
    if (score >= 90)      circle.style.stroke = "#43d9ad";
    else if (score >= 70) circle.style.stroke = "#7bc8a4";
    else if (score >= 50) circle.style.stroke = "#f4c430";
    else                  circle.style.stroke = "#e63946";
  }
  setVal(`${prefix}-quality-score`, score);
  const grade = qualityGrade(score);
  const gradeEl = document.getElementById(`${prefix}-quality-grade`);
  if (gradeEl) {
    gradeEl.textContent = grade.label;
    gradeEl.className = `quality-grade ${grade.cls}`;
  }
}

// ─── WARNING ALERTS SYSTEM ────────────────────────────────────
/**
 * Checks all metrics against thresholds. Updates the alert banner
 * at the top of the view. Each triggered threshold shows a pill.
 *
 * DCCN relevance:
 *  FPS < 20        → Video jitter / UDP packet loss causing frame drops
 *  Packet Loss > 5% → Severe UDP loss, RTCP reporting congestion
 *  Latency > 250ms  → High RTT, possible routing issues
 *  Bitrate < 300   → Bandwidth congestion, GCC throttling encoder
 *  Quality < 60    → Overall stream health below acceptable threshold
 */
function checkAlerts(prefix, { fps, lossPct, rttMs, bitrateKbps, qualityScore }) {
  const T = ANALYTICS_CONFIG.THRESHOLDS;
  const alerts = [];
  let hasCrit = false;

  if (fps !== null && fps < T.FPS_LOW) {
    alerts.push({ msg: `⚠ FPS: ${fps.toFixed(1)} (< ${T.FPS_LOW})`, crit: fps < 10 });
  }
  if (lossPct !== null && lossPct > T.PACKET_LOSS_HIGH) {
    alerts.push({ msg: `⚠ Packet Loss: ${lossPct.toFixed(1)}% (> ${T.PACKET_LOSS_HIGH}%)`, crit: lossPct > 15 });
  }
  if (rttMs !== null && rttMs > T.LATENCY_HIGH) {
    alerts.push({ msg: `⚠ Latency: ${rttMs.toFixed(0)}ms (> ${T.LATENCY_HIGH}ms)`, crit: rttMs > 500 });
  }
  if (bitrateKbps !== null && bitrateKbps > 0 && bitrateKbps < T.BITRATE_LOW) {
    alerts.push({ msg: `⚠ Bitrate: ${bitrateKbps.toFixed(0)} Kbps (< ${T.BITRATE_LOW})`, crit: bitrateKbps < 100 });
  }
  if (qualityScore !== null && qualityScore < T.QUALITY_LOW) {
    alerts.push({ msg: `⚠ Quality: ${qualityScore}/100 (< ${T.QUALITY_LOW})`, crit: qualityScore < 40 });
  }

  hasCrit = alerts.some(a => a.crit);

  const banner = document.getElementById(`${prefix}-alert-banner`);
  if (!banner) return;

  if (alerts.length === 0) {
    banner.innerHTML = "";
    banner.classList.add("hidden");
    banner.classList.remove("has-crit");
  } else {
    banner.classList.remove("hidden");
    banner.className = `alert-banner${hasCrit ? " has-crit" : ""}`;
    banner.innerHTML = alerts
      .map(a => `<span class="alert-pill${a.crit ? " crit" : ""}">${a.msg}</span>`)
      .join("");
  }
}

// ─── CORE: Poll getStats() for Broadcaster ───────────────────
/**
 * Called every POLL_INTERVAL_MS while broadcasting.
 * Iterates all active RTCPeerConnections (one per viewer).
 * Averages stats across all connections for the dashboard.
 *
 * getStats() fields used:
 *   outbound-rtp:  bytesSent, packetsSent, framesSent,
 *                  frameWidth, frameHeight, framesPerSecond
 *   candidate-pair: currentRoundTripTime, availableOutgoingBitrate,
 *                   availableIncomingBitrate
 *   codec:          mimeType
 *   remote-inbound-rtp: packetsLost, jitter (reported by remote receiver)
 */
async function pollBroadcasterStats() {
  const pcs = state.peerConnections; // From app.js state
  const pcList = Object.values(pcs);
  if (pcList.length === 0) {
    updateDashboardNoData("bc");
    return;
  }

  // Aggregate accumulators across all viewer connections
  let totalBytesSent = 0, totalBitrate = 0, totalFps = 0;
  let totalRtt = 0, totalLoss = 0, totalJitter = 0;
  let totalAvailOut = 0, totalAvailIn = 0;
  let resolution = "—", codec = "—";
  let connCount = 0;

  for (const pc of pcList) {
    if (pc.connectionState !== "connected" && pc.connectionState !== "completed") continue;

    let stats;
    try {
      stats = await pc.getStats();
    } catch (e) {
      continue;
    }

    let bytesSent = 0, packetsSent = 0, framesSent = 0;
    let rttSec = 0, availOut = 0, availIn = 0;
    let packetsLost = 0, jitterSec = 0;
    let frameWidth = 0, frameHeight = 0, mimeType = "";
    let gotCandidate = false;

    stats.forEach((report) => {
      switch (report.type) {

        case "outbound-rtp":
          if (report.kind === "video") {
            // bytesSent: cumulative bytes sent as RTP payload
            bytesSent    = report.bytesSent    || 0;
            packetsSent  = report.packetsSent  || 0;
            framesSent   = report.framesSent   || 0;
            frameWidth   = report.frameWidth   || 0;
            frameHeight  = report.frameHeight  || 0;
          }
          break;

        case "candidate-pair":
          // Only use the nominated (active) candidate pair
          if (report.nominated || report.state === "succeeded") {
            // currentRoundTripTime: RTT in seconds (multiply by 1000 for ms)
            rttSec   = report.currentRoundTripTime    || 0;
            availOut = report.availableOutgoingBitrate || 0;  // bits/sec
            availIn  = report.availableIncomingBitrate || 0;
            gotCandidate = true;
          }
          break;

        case "remote-inbound-rtp":
          // Receiver's perspective: jitter and packet loss they see
          if (report.kind === "video") {
            packetsLost = report.packetsLost || 0;
            jitterSec   = report.jitter      || 0; // seconds
          }
          break;

        case "codec":
          if (report.mimeType && report.mimeType.startsWith("video/")) {
            mimeType = report.mimeType.replace("video/", ""); // "VP8", "H264"
          }
          break;
      }
    });

    // Compute per-interval deltas
    const prevBytes  = analyticsState.prevStats.bytesSent;
    const prevFrames = analyticsState.prevStats.framesSent;
    const prevPkts   = analyticsState.prevStats.packetsSent;
    const prevLost   = analyticsState.prevStats.packetsLost;

    const bytesDelta   = bytesSent  - prevBytes;
    const framesDelta  = framesSent - prevFrames;
    const packetsDelta = packetsSent - prevPkts;
    const lostDelta    = packetsLost - prevLost;

    // bitrate in Kbps: (bytes × 8) / interval_seconds / 1000
    const bitrateKbps = (bytesDelta * 8) / (ANALYTICS_CONFIG.POLL_INTERVAL_MS / 1000) / 1000;
    const fps         = framesDelta / (ANALYTICS_CONFIG.POLL_INTERVAL_MS / 1000);
    const lossPct     = packetsDelta > 0 ? (lostDelta / packetsDelta) * 100 : 0;

    totalBytesSent += bytesSent;
    totalBitrate   += bitrateKbps;
    totalFps       += fps;
    totalRtt       += rttSec * 1000; // Convert to ms
    totalLoss      += lossPct;
    totalJitter    += jitterSec * 1000;
    totalAvailOut  += availOut / 1000; // Convert bits/s to Kbps
    totalAvailIn   += availIn  / 1000;

    if (frameWidth && frameHeight) resolution = `${frameWidth}×${frameHeight}`;
    if (mimeType) codec = mimeType;

    // Update previous stats snapshot
    analyticsState.prevStats.bytesSent    = bytesSent;
    analyticsState.prevStats.framesSent   = framesSent;
    analyticsState.prevStats.packetsSent  = packetsSent;
    analyticsState.prevStats.packetsLost  = packetsLost;

    connCount++;
  }

  if (connCount === 0) {
    updateDashboardNoData("bc");
    return;
  }

  // Average across all connections
  const avgBitrate  = totalBitrate  / connCount;
  const avgFps      = totalFps      / connCount;
  const avgRtt      = totalRtt      / connCount;
  const avgLoss     = Math.max(0, totalLoss / connCount);
  const avgJitter   = totalJitter   / connCount;
  const avgAvailOut = totalAvailOut / connCount;
  const avgAvailIn  = totalAvailIn  / connCount;

  // Quality calculations
  const qualityScore = calcQualityScore(avgBitrate, avgFps, avgLoss, avgJitter);
  const elapsed = analyticsState.streamStartTime
    ? (Date.now() - analyticsState.streamStartTime) / 1000 : 0;

  // ── Update DOM ──────────────────────────────────────────────
  setVal("bc-bitrate",      fmtBitrate(avgBitrate));
  setVal("bc-fps",          avgFps.toFixed(1));
  setVal("bc-resolution",   resolution);
  setVal("bc-codec",        codec || "—");
  setVal("bc-packet-loss",  avgLoss.toFixed(2));
  setVal("bc-rtt",          avgRtt.toFixed(1));
  setVal("bc-jitter",       avgJitter.toFixed(1));
  setVal("bc-avail-out",    avgAvailOut > 0 ? avgAvailOut.toFixed(0) : "—");
  setVal("bc-avail-in",     avgAvailIn  > 0 ? avgAvailIn.toFixed(0)  : "—");
  setVal("bc-dash-viewers", Object.keys(pcs).length);
  setVal("bc-dash-duration", fmtDuration(elapsed));
  setVal("bc-duration",     fmtDuration(elapsed));
  setVal("bc-total-bytes",  fmtBytes(totalBytesSent));
  setVal("bc-upload-rate",  avgBitrate.toFixed(0));

  // HUD overlay (always visible on video, regardless of dashboard open)
  setVal("bc-hud-fps",     avgFps.toFixed(0) + " fps");
  setVal("bc-hud-bitrate", avgBitrate.toFixed(0) + " kbps");
  setVal("bc-hud-quality", qualityScore + "%");

  updateQualityRing("bc", qualityScore);
  updateSignalBars("bc", avgRtt, avgLoss, avgJitter);

  // Warn card highlighting
  applyWarnClass("bc-bitrate",     avgBitrate < ANALYTICS_CONFIG.THRESHOLDS.BITRATE_LOW && avgBitrate > 0);
  applyWarnClass("bc-fps",         avgFps < ANALYTICS_CONFIG.THRESHOLDS.FPS_LOW && avgFps > 0);
  applyWarnClass("bc-packet-loss", avgLoss > ANALYTICS_CONFIG.THRESHOLDS.PACKET_LOSS_HIGH);
  applyWarnClass("bc-rtt",         avgRtt > ANALYTICS_CONFIG.THRESHOLDS.LATENCY_HIGH);

  // ── Push to Charts ──────────────────────────────────────────
  pushChartData(analyticsState.charts["bc-bitrate"],  avgBitrate);
  pushChartData(analyticsState.charts["bc-fps"],      avgFps);
  pushChartData(analyticsState.charts["bc-loss"],     avgLoss);
  pushChartData(analyticsState.charts["bc-rtt"],      avgRtt);
  pushChartData(analyticsState.charts["bc-quality"],  qualityScore);
  pushChartData(analyticsState.charts["bc-avail"],    avgAvailOut > 0 ? avgAvailOut : null);

  // ── Alerts ──────────────────────────────────────────────────
  checkAlerts("bc", {
    fps: avgFps, lossPct: avgLoss, rttMs: avgRtt,
    bitrateKbps: avgBitrate, qualityScore,
  });
}

// ─── CORE: Poll getStats() for Viewer ────────────────────────
/**
 * Called every POLL_INTERVAL_MS while viewing.
 * Uses state.peerConnection (single connection, viewer side).
 *
 * Viewer-side getStats() fields:
 *   inbound-rtp:  bytesReceived, packetsReceived, packetsLost,
 *                 framesDecoded, framesDropped, frameWidth, frameHeight,
 *                 jitter, framesPerSecond
 *   candidate-pair: currentRoundTripTime, availableIncomingBitrate
 *   codec:          mimeType
 */
async function pollViewerStats() {
  const pc = state.peerConnection;
  if (!pc || (pc.connectionState !== "connected" && pc.connectionState !== "completed")) {
    updateDashboardNoData("vw");
    return;
  }

  let stats;
  try {
    stats = await pc.getStats();
  } catch (e) {
    return;
  }

  let bytesReceived = 0, packetsReceived = 0, packetsLost = 0;
  let framesDecoded = 0, framesDropped = 0;
  let frameWidth = 0, frameHeight = 0;
  let jitterSec = 0, rttSec = 0, availIn = 0;
  let mimeType = "";

  stats.forEach((report) => {
    switch (report.type) {

      case "inbound-rtp":
        if (report.kind === "video") {
          // bytesReceived: cumulative RTP payload bytes received
          bytesReceived   = report.bytesReceived   || 0;
          packetsReceived = report.packetsReceived  || 0;
          packetsLost     = report.packetsLost      || 0;
          framesDecoded   = report.framesDecoded    || 0;
          framesDropped   = report.framesDropped    || 0;
          frameWidth      = report.frameWidth       || 0;
          frameHeight     = report.frameHeight      || 0;
          // jitter: arrival time variance in seconds (RFC 3550 §6.4.1)
          jitterSec       = report.jitter           || 0;
        }
        break;

      case "candidate-pair":
        if (report.nominated || report.state === "succeeded") {
          rttSec  = report.currentRoundTripTime    || 0;
          availIn = report.availableIncomingBitrate || 0;
        }
        break;

      case "codec":
        if (report.mimeType && report.mimeType.startsWith("video/")) {
          mimeType = report.mimeType.replace("video/", "");
        }
        break;
    }
  });

  // Deltas for rate calculations
  const prevBytes   = analyticsState.prevStats.bytesReceived;
  const prevFrames  = analyticsState.prevStats.framesDecoded;
  const prevPkts    = analyticsState.prevStats.packetsLost;

  const bytesDelta  = bytesReceived - prevBytes;
  const framesDelta = framesDecoded - prevFrames;
  const lostDelta   = packetsLost   - prevPkts;

  const bitrateKbps = (bytesDelta * 8) / (ANALYTICS_CONFIG.POLL_INTERVAL_MS / 1000) / 1000;
  const fps         = framesDelta / (ANALYTICS_CONFIG.POLL_INTERVAL_MS / 1000);
  const lossPct     = packetsReceived > 0
    ? Math.max(0, (packetsLost / (packetsReceived + packetsLost)) * 100)
    : 0;
  const rttMs       = rttSec * 1000;
  const jitterMs    = jitterSec * 1000;
  const availInKbps = availIn / 1000;

  // Update snapshots
  analyticsState.prevStats.bytesReceived = bytesReceived;
  analyticsState.prevStats.framesDecoded = framesDecoded;
  analyticsState.prevStats.packetsLost   = packetsLost;

  // Quality calculations
  const qualityScore = calcQualityScore(bitrateKbps, fps, lossPct, jitterMs);
  const elapsed = analyticsState.streamStartTime
    ? (Date.now() - analyticsState.streamStartTime) / 1000 : 0;

  // ── Update DOM ──────────────────────────────────────────────
  setVal("vw-bitrate",        fmtBitrate(bitrateKbps));
  setVal("vw-fps",            Math.max(0, fps).toFixed(1));
  setVal("vw-resolution",     frameWidth ? `${frameWidth}×${frameHeight}` : "—");
  setVal("vw-codec",          mimeType || "—");
  setVal("vw-packet-loss",    lossPct.toFixed(2));
  setVal("vw-rtt",            rttMs.toFixed(1));
  setVal("vw-jitter",         jitterMs.toFixed(1));
  setVal("vw-avail-in",       availInKbps > 0 ? availInKbps.toFixed(0) : "—");
  setVal("vw-download-rate",  bitrateKbps.toFixed(0));
  setVal("vw-dash-duration",  fmtDuration(elapsed));
  setVal("vw-duration",       fmtDuration(elapsed));
  setVal("vw-total-bytes",    fmtBytes(bytesReceived));
  setVal("vw-frames-decoded", framesDecoded.toLocaleString());
  setVal("vw-frames-dropped", framesDropped.toLocaleString());

  // HUD
  setVal("vw-hud-fps",     Math.max(0, fps).toFixed(0) + " fps");
  setVal("vw-hud-bitrate", bitrateKbps.toFixed(0) + " kbps");
  setVal("vw-hud-quality", qualityScore + "%");

  updateQualityRing("vw", qualityScore);
  updateSignalBars("vw", rttMs, lossPct, jitterMs);

  applyWarnClass("vw-bitrate",     bitrateKbps < ANALYTICS_CONFIG.THRESHOLDS.BITRATE_LOW && bitrateKbps > 0);
  applyWarnClass("vw-fps",         fps < ANALYTICS_CONFIG.THRESHOLDS.FPS_LOW && fps > 0);
  applyWarnClass("vw-packet-loss", lossPct > ANALYTICS_CONFIG.THRESHOLDS.PACKET_LOSS_HIGH);
  applyWarnClass("vw-rtt",         rttMs > ANALYTICS_CONFIG.THRESHOLDS.LATENCY_HIGH);

  // ── Push to Charts ──────────────────────────────────────────
  pushChartData(analyticsState.charts["vw-bitrate"], bitrateKbps);
  pushChartData(analyticsState.charts["vw-fps"],     Math.max(0, fps));
  pushChartData(analyticsState.charts["vw-loss"],    lossPct);
  pushChartData(analyticsState.charts["vw-rtt"],     rttMs);
  pushChartData(analyticsState.charts["vw-quality"], qualityScore);
  pushChartData(analyticsState.charts["vw-jitter"],  jitterMs);

  // ── Alerts ──────────────────────────────────────────────────
  checkAlerts("vw", {
    fps, lossPct, rttMs, bitrateKbps, qualityScore,
  });
}

// ─── Apply / Remove Warning Card Class ───────────────────────
function applyWarnClass(metricId, isWarn) {
  // Find parent .metric-card of the element with this id
  const el = document.getElementById(metricId);
  if (!el) return;
  const card = el.closest(".metric-card");
  if (!card) return;
  card.classList.toggle("warn-card", isWarn);
}

// ─── Reset Dashboard to "—" when no data ─────────────────────
function updateDashboardNoData(prefix) {
  const ids = ["bitrate", "fps", "resolution", "codec", "packet-loss",
               "rtt", "jitter", "avail-out", "avail-in", "upload-rate", "download-rate"];
  ids.forEach(id => setVal(`${prefix}-${id}`, "—"));
}

// ─── Start Analytics Polling ──────────────────────────────────
/**
 * Starts the 1-second polling loop.
 * Called from startBroadcast() / joinStream() hooks below.
 */
function startAnalytics(prefix) {
  stopAnalytics(); // Ensure no duplicate timers
  analyticsState.streamStartTime = Date.now();
  analyticsState.prevStats = {
    bytesSent: 0, bytesReceived: 0,
    framesSent: 0, framesDecoded: 0,
    packetsSent: 0, packetsLost: 0,
  };

  initCharts(prefix);
  setupChartDefaults();

  const pollFn = prefix === "bc" ? pollBroadcasterStats : pollViewerStats;

  analyticsState.pollTimer = setInterval(() => {
    pollFn().catch(e => console.warn("[Analytics] poll error:", e));
  }, ANALYTICS_CONFIG.POLL_INTERVAL_MS);

  console.log(`[Analytics] Started polling for ${prefix}`);
}

function stopAnalytics() {
  if (analyticsState.pollTimer) {
    clearInterval(analyticsState.pollTimer);
    analyticsState.pollTimer = null;
  }
  analyticsState.streamStartTime = null;
  // Destroy all Chart.js instances to free canvas contexts
  Object.values(analyticsState.charts).forEach(c => c?.destroy());
  analyticsState.charts = {};
}

// ─── Dashboard Toggle ─────────────────────────────────────────
/**
 * Shows/hides the analytics dashboard panel.
 * Called by the "📊 Analytics" button in the header.
 * Charts are lazy-initialized on first open.
 */
function toggleDashboard(prefix) {
  const dash = document.getElementById(`${prefix}-dashboard`);
  if (!dash) return;
  dash.classList.toggle("hidden");
  // Scroll dashboard into view smoothly
  if (!dash.classList.contains("hidden")) {
    dash.scrollIntoView({ behavior: "smooth", block: "start" });
  }
}

// ─── HOOK INTO EXISTING app.js FUNCTIONS ─────────────────────
/**
 * We wrap the existing functions from app.js so we can
 * start/stop analytics without touching the original file.
 *
 * Pattern: save reference → replace with wrapper → call original.
 * This is standard "monkey-patching" / aspect-oriented augmentation.
 */

// Wait for app.js to finish loading (it's synchronous, so immediate)
document.addEventListener("DOMContentLoaded", () => {
  // ── Hook: startBroadcast ──────────────────────────────────
  const _origStartBroadcast = window.startBroadcast;
  window.startBroadcast = async function () {
    await _origStartBroadcast.apply(this, arguments);
    // Start analytics after a short delay to let the stream initialize
    setTimeout(() => startAnalytics("bc"), 2000);
  };

  // ── Hook: joinStream ──────────────────────────────────────
  const _origJoinStream = window.joinStream;
  window.joinStream = async function () {
    await _origJoinStream.apply(this, arguments);
    setTimeout(() => startAnalytics("vw"), 3000);
  };

  // ── Hook: cleanup ─────────────────────────────────────────
  const _origCleanup = window.cleanup;
  window.cleanup = function () {
    stopAnalytics();
    _origCleanup.apply(this, arguments);
  };

  console.log("[Analytics] Engine initialized — hooks installed on startBroadcast, joinStream, cleanup");
});

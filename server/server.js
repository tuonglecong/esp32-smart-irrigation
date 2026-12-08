const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const WEB_DIR = path.resolve(__dirname, "..", "web");

// ============================================================
// HAM XAC SUAT THONG KE (IQR LOAI NGOAI LAI + SAI SO CHUAN)
// ============================================================
function percentile(sorted, p) {
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function statsIQR(samples) {
  if (!samples.length) return { mean: 0, std: 0, n: 0, outliers: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const q1 = percentile(sorted, 0.25);
  const q3 = percentile(sorted, 0.75);
  const iqr = q3 - q1;
  const lo = q1 - 1.5 * iqr;
  const hi = q3 + 1.5 * iqr;
  const inliers = sorted.filter((v) => v >= lo && v <= hi);
  const arr = inliers.length ? inliers : sorted;
  const mean = arr.reduce((s, v) => s + v, 0) / arr.length;
  const variance = arr.length > 1
    ? arr.reduce((s, v) => s + (v - mean) ** 2, 0) / (arr.length - 1)
    : 0;
  return {
    mean,
    std: Math.sqrt(variance),
    n: arr.length,
    outliers: samples.length - arr.length
  };
}

function parseEnvAdc(name) {
  if (process.env[name] === undefined || process.env[name] === "") return null;
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 && v <= 4095 ? v : null;
}

const envDry = parseEnvAdc("ADC_DRY");
const envWet = parseEnvAdc("ADC_WET");
const hasEnvCalib = envDry !== null && envWet !== null && Math.abs(envDry - envWet) >= 50;

// ============================================================
// TRANG THAI HE THONG TREN SERVER (CHAY 24/7)
// ============================================================
const CALIB_SAMPLES_NEEDED = 15;
const recentRaw = [];
const calibSamples = [];

const state = {
  espOnline: false,
  lastSeenMs: 0,
  sensorEnabled: true,
  sensorFault: false,
  rawAdc: null,
  rawStd: 0,
  moisture: null,
  moistureErr: null,
  calibrated: hasEnvCalib,
  adcDry: hasEnvCalib ? envDry : null,
  adcWet: hasEnvCalib ? envWet : null,
  dryStd: 0,
  wetStd: 0,
  samplingTarget: null,
  samplingCount: 0,
  samplingNeeded: CALIB_SAMPLES_NEEDED,
  calibError: null,
  motor: false,
  autoMode: true,
  dryThresh: 35,
  wetThresh: 70
};

// Danh sach cac trinh duyet dang ket noi SSE de day du lieu tuc thi
const sseClients = new Set();

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8"
};

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type"
  });
  res.end(JSON.stringify(data));
}

function readBody(req, callback) {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    try {
      callback(null, body ? JSON.parse(body) : {});
    } catch (e) {
      callback(e);
    }
  });
}

function broadcastState() {
  state.espOnline = Date.now() - state.lastSeenMs < 4000;
  const payload = `data: ${JSON.stringify(state)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

// Kiem tra ESP32 offline dinh ky moi 2 giay
setInterval(() => {
  const wasOnline = state.espOnline;
  const nowOnline = Date.now() - state.lastSeenMs < 4000;
  if (wasOnline !== nowOnline) {
    state.espOnline = nowOnline;
    if (!nowOnline && state.autoMode && state.motor) {
      state.motor = false;
      console.log("[AUTO] ESP32 mat ket noi -> TAT MOTOR");
    }
    broadcastState();
  }
}, 2000).unref();

// ============================================================
// TINH DO AM TU RAW ADC (TRUYEN SAI SO THONG KE) & AUTO MOTOR
// ============================================================
function computeMoistureWithError(raw, rawStd) {
  if (!state.calibrated || state.adcDry === null || state.adcWet === null) {
    return { moisture: null, moistureErr: null };
  }
  const denom = state.adcDry - state.adcWet;
  if (Math.abs(denom) < 1e-6) return { moisture: null, moistureErr: null };

  const pRaw = (state.adcDry - raw) / denom;
  const p = Math.max(0, Math.min(1, pRaw));
  const moisture = Math.round(p * 10000) / 100;

  // Lan truyen sai so chuan cho M(x, mu_d, mu_w), nhan 1.96 de ra khoang tin cay 95%
  const sx = Number.isFinite(rawStd) ? rawStd : 0;
  const sigmaM = (100 / Math.abs(denom)) * Math.sqrt(
    sx ** 2 + ((1 - p) * state.dryStd) ** 2 + (p * state.wetStd) ** 2
  );
  const moistureErr = Math.round(1.96 * sigmaM * 100) / 100;
  return { moisture, moistureErr };
}

function finalizeCalibration(target) {
  const st = statsIQR(calibSamples);
  const prevDry = state.adcDry, prevDryStd = state.dryStd;
  const prevWet = state.adcWet, prevWetStd = state.wetStd;

  if (target === "dry") {
    state.adcDry = Math.round(st.mean * 10) / 10;
    state.dryStd = Math.round(st.std * 100) / 100;
  } else {
    state.adcWet = Math.round(st.mean * 10) / 10;
    state.wetStd = Math.round(st.std * 100) / 100;
  }

  state.calibError = null;
  if (state.adcDry !== null && state.adcWet !== null) {
    const sep = Math.abs(state.adcDry - state.adcWet);
    const minSep = Math.max(50, 3 * (state.dryStd + state.wetStd));
    if (sep < minSep) {
      state.adcDry = prevDry;
      state.dryStd = prevDryStd;
      state.adcWet = prevWet;
      state.wetStd = prevWetStd;
      state.calibError = `Khoang KHO-UOT qua hep hoac trung lap (${sep.toFixed(1)} < ${minSep.toFixed(1)} ADC). Kiem tra cam bien roi lay mau lai.`;
    } else {
      state.calibrated = true;
    }
  }

  state.samplingTarget = null;
  state.samplingCount = 0;
  calibSamples.length = 0;
}

function runAutoLogic() {
  if (!state.autoMode || !state.sensorEnabled) return;
  if (!state.calibrated || state.sensorFault || state.moisture === null) {
    if (state.motor) {
      state.motor = false;
      console.log("[AUTO] Chua hieu chuan hoac cam bien loi -> TAT MOTOR");
    }
    return;
  }
  if (state.moisture < state.dryThresh && !state.motor) {
    state.motor = true;
    console.log(`[AUTO] Do am ${state.moisture}% < ${state.dryThresh}% -> BAT MOTOR`);
  } else if (state.moisture >= state.wetThresh && state.motor) {
    state.motor = false;
    console.log(`[AUTO] Do am ${state.moisture}% >= ${state.wetThresh}% -> TAT MOTOR`);
  }
}

// ============================================================
// HTTP SERVER (PHUC VU WEB + API + SSE REAL-TIME)
// ============================================================
const server = http.createServer((req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    });
    return res.end();
  }

  const urlPath = req.url.split("?")[0];

  // 1. API cho ESP32: gui du lieu cam bien & nhan lenh dieu khien
  if (urlPath === "/api/esp/sync" && req.method === "POST") {
    return readBody(req, (err, body) => {
      if (err) return sendJson(res, 400, { error: "JSON khong hop le" });

      state.espOnline = true;
      state.lastSeenMs = Date.now();

      if (typeof body.rawAdc === "number" && Number.isFinite(body.rawAdc)) {
        const raw = Math.round(body.rawAdc * 10) / 10;
        const burstStd = typeof body.rawStd === "number" && Number.isFinite(body.rawStd) && body.rawStd >= 0
          ? body.rawStd : 0;

        recentRaw.push(raw);
        if (recentRaw.length > 20) recentRaw.shift();

        const liveStats = statsIQR(recentRaw);
        state.rawAdc = raw;
        state.rawStd = Math.round((burstStd > 0 ? burstStd : liveStats.std) * 100) / 100;
        state.sensorFault = raw >= 4090 || raw <= 20;

        if (state.samplingTarget) {
          calibSamples.push(raw);
          state.samplingCount = calibSamples.length;
          if (calibSamples.length >= state.samplingNeeded) {
            finalizeCalibration(state.samplingTarget);
          }
        }

        if (state.sensorEnabled) {
          const resCalc = computeMoistureWithError(raw, state.rawStd);
          state.moisture = resCalc.moisture;
          state.moistureErr = resCalc.moistureErr;
        }
      }

      runAutoLogic();
      broadcastState();

      return sendJson(res, 200, {
        sensorEnabled: state.sensorEnabled,
        motor: state.motor,
        calibrated: state.calibrated
      });
    });
  }

  // 2. SSE Stream cho Web: day du lieu tuc thi (do tre ~0ms)
  if (urlPath === "/api/web/stream" && req.method === "GET") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      "Access-Control-Allow-Origin": "*"
    });
    state.espOnline = Date.now() - state.lastSeenMs < 4000;
    res.write(`data: ${JSON.stringify(state)}\n\n`);
    sseClients.add(res);

    req.on("close", () => {
      sseClients.delete(res);
    });
    return;
  }

  // 3. API cho Web: lay trang thai moi nhat (fallback)
  if (urlPath === "/api/web/status" && req.method === "GET") {
    state.espOnline = Date.now() - state.lastSeenMs < 4000;
    return sendJson(res, 200, state);
  }

  // 4. API cho Web: cap nhat cau hinh / dieu khien motor / hieu chuan thong ke
  if (urlPath === "/api/web/control" && req.method === "POST") {
    return readBody(req, (err, body) => {
      if (err) return sendJson(res, 400, { error: "JSON khong hop le" });

      const prevDry = state.adcDry, prevWet = state.adcWet;
      let calibChanged = false;

      if (body.calibrate === "dry" || body.calibrate === "wet") {
        if (!(Date.now() - state.lastSeenMs < 4000)) {
          return sendJson(res, 400, { error: "ESP32 dang offline, khong the thu mau thong ke" });
        }
        calibSamples.length = 0;
        state.samplingTarget = body.calibrate;
        state.samplingCount = 0;
        state.calibError = null;
      } else if (body.calibrate === "cancel") {
        calibSamples.length = 0;
        state.samplingTarget = null;
        state.samplingCount = 0;
      } else if (body.calibrate === "reset") {
        calibSamples.length = 0;
        state.samplingTarget = null;
        state.samplingCount = 0;
        state.adcDry = null;
        state.adcWet = null;
        state.dryStd = 0;
        state.wetStd = 0;
        state.calibrated = false;
        state.moisture = null;
        state.moistureErr = null;
        state.calibError = null;
      }

      if (typeof body.adcDry === "number" && Number.isFinite(body.adcDry) && body.adcDry >= 0 && body.adcDry <= 4095) {
        state.adcDry = Math.round(body.adcDry * 10) / 10;
        state.dryStd = 0;
        calibChanged = true;
      }
      if (typeof body.adcWet === "number" && Number.isFinite(body.adcWet) && body.adcWet >= 0 && body.adcWet <= 4095) {
        state.adcWet = Math.round(body.adcWet * 10) / 10;
        state.wetStd = 0;
        calibChanged = true;
      }

      if (calibChanged && state.adcDry !== null && state.adcWet !== null) {
        if (Math.abs(state.adcDry - state.adcWet) < 50) {
          state.adcDry = prevDry;
          state.adcWet = prevWet;
          return sendJson(res, 400, { error: "Gia tri KHO va UOT phai cach nhau it nhat 50 ADC" });
        }
        state.calibrated = true;
        state.calibError = null;
      }

      if (typeof body.autoMode === "boolean") state.autoMode = body.autoMode;
      if (typeof body.sensorEnabled === "boolean") state.sensorEnabled = body.sensorEnabled;
      if (typeof body.dryThresh === "number") state.dryThresh = body.dryThresh;
      if (typeof body.wetThresh === "number") state.wetThresh = body.wetThresh;
      if (typeof body.motor === "boolean" && !state.autoMode) {
        state.motor = body.motor;
      }

      if (calibChanged && state.rawAdc !== null) {
        const resCalc = computeMoistureWithError(state.rawAdc, state.rawStd);
        state.moisture = resCalc.moisture;
        state.moistureErr = resCalc.moistureErr;
      }

      runAutoLogic();
      broadcastState();
      return sendJson(res, 200, state);
    });
  }

  // 5. Phuc vu file tinh trong thu muc web/
  const filePath = path.join(WEB_DIR, urlPath === "/" ? "index.html" : urlPath);
  if (!filePath.startsWith(WEB_DIR)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }
  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404);
      return res.end("Not found");
    }
    const ext = path.extname(filePath);
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "text/plain",
      "Cache-Control": "no-cache"
    });
    res.end(content);
  });
});

if (require.main === module) {
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Server 24/7 dang chay tai cong ${PORT}`);
  });
}

module.exports = { server, statsIQR, computeMoistureWithError, state };

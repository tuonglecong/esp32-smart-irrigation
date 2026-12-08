const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const WEB_DIR = path.resolve(__dirname, "..", "web");

// ============================================================
// TRANG THAI HE THONG TREN SERVER (CHAY 24/7)
// ============================================================
const state = {
  espOnline: false,
  lastSeenMs: 0,
  sensorEnabled: true,
  rawAdc: 0,
  moisture: 0,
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
// LOGIC TU DONG TUOI CAY TREN SERVER
// ============================================================
function runAutoLogic() {
  if (!state.autoMode || !state.sensorEnabled) return;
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
        state.rawAdc = Math.round(body.rawAdc);
      }
      if (state.sensorEnabled && typeof body.moisture === "number" && Number.isFinite(body.moisture)) {
        state.moisture = Math.round(Math.max(0, Math.min(100, body.moisture)) * 100) / 100;
      }

      runAutoLogic();
      broadcastState();

      return sendJson(res, 200, {
        sensorEnabled: state.sensorEnabled,
        motor: state.motor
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

  // 4. API cho Web: cap nhat cau hinh / dieu khien motor / cam bien
  if (urlPath === "/api/web/control" && req.method === "POST") {
    return readBody(req, (err, body) => {
      if (err) return sendJson(res, 400, { error: "JSON khong hop le" });

      if (typeof body.autoMode === "boolean") state.autoMode = body.autoMode;
      if (typeof body.sensorEnabled === "boolean") state.sensorEnabled = body.sensorEnabled;
      if (typeof body.dryThresh === "number") state.dryThresh = body.dryThresh;
      if (typeof body.wetThresh === "number") state.wetThresh = body.wetThresh;
      if (typeof body.motor === "boolean" && !state.autoMode) {
        state.motor = body.motor;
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

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Server 24/7 dang chay tai cong ${PORT}`);
});

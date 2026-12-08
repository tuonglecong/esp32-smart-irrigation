// ============================================================
// CAU HINH & TRANG THAI (SSE REAL-TIME - DO TRE THAP)
// ============================================================
const MAX_POINTS = 40;
const PREDICT_STEPS = 6;
const STEP_SEC = 0.5;

let autoMode = true;
let sensorEnabled = true;
let currentMotor = false;

let history = [];
let startTimeMs = Date.now();

// ============================================================
// KHOI TAO BIEU DO MUOT & DEP (Chart.js)
// ============================================================
const canvas = document.getElementById("moistureChart");
const ctx = canvas.getContext("2d");

const areaGradient = ctx.createLinearGradient(0, 0, 0, 340);
areaGradient.addColorStop(0, "rgba(3, 105, 161, 0.24)");
areaGradient.addColorStop(1, "rgba(3, 105, 161, 0.02)");

const moistureChart = new Chart(ctx, {
  type: "line",
  data: {
    labels: [],
    datasets: [
      {
        label: "Độ ẩm thực tế (%)",
        data: [],
        borderColor: "#0369a1",
        borderWidth: 3,
        backgroundColor: areaGradient,
        fill: true,
        tension: 0.28,
        pointRadius: 3.5,
        pointHoverRadius: 6,
        pointBackgroundColor: "#0369a1",
        pointBorderColor: "#ffffff",
        pointBorderWidth: 1.5
      },
      {
        label: "Đường dự đoán (%)",
        data: [],
        borderColor: "#d97706",
        borderWidth: 2.5,
        borderDash: [7, 5],
        fill: false,
        tension: 0.2,
        pointRadius: 3,
        pointHoverRadius: 5,
        pointBackgroundColor: "#d97706",
        pointBorderColor: "#ffffff",
        pointBorderWidth: 1
      }
    ]
  },
  options: {
    responsive: true,
    maintainAspectRatio: false,
    devicePixelRatio: Math.max(window.devicePixelRatio || 1, 2),
    animation: { duration: 200, easing: "easeOutQuart" },
    interaction: { mode: "index", intersect: false },
    plugins: {
      legend: {
        labels: {
          usePointStyle: true,
          boxWidth: 10,
          color: "#0f172a",
          font: { size: 13, weight: "700" }
        }
      },
      tooltip: {
        backgroundColor: "#0f172a",
        titleColor: "#f8fafc",
        bodyColor: "#ffffff",
        padding: 10,
        cornerRadius: 8
      }
    },
    scales: {
      x: {
        border: { color: "#94a3b8" },
        grid: { color: "rgba(148, 163, 184, 0.18)" },
        ticks: { maxTicksLimit: 8, color: "#1e293b", font: { size: 12, weight: "600" } }
      },
      y: {
        min: 0,
        max: 100,
        border: { color: "#94a3b8" },
        grid: { color: "rgba(100, 116, 139, 0.28)" },
        ticks: {
          stepSize: 10,
          color: "#1e293b",
          font: { size: 12, weight: "600" },
          callback: (v) => `${v}%`
        }
      }
    }
  }
});

// ============================================================
// NHAN DU LIEU TUC THI QUA SSE (/api/web/stream)
// ============================================================
function updateThresholds(data) {
  for (const id of ["dryThresh", "wetThresh"]) {
    const el = document.getElementById(id);
    if (el && typeof data[id] === "number" && document.activeElement !== el) {
      el.value = data[id];
    }
  }
}

function applyServerState(data) {
  setConnected(true, data.espOnline);
  sensorEnabled = data.sensorEnabled;
  currentMotor = data.motor;
  autoMode = data.autoMode;

  document.getElementById("moistureVal").textContent = data.moisture.toFixed(2);
  document.getElementById("moistureBar").style.width = `${Math.max(0, Math.min(100, data.moisture))}%`;
  document.getElementById("rawAdcVal").textContent = data.rawAdc;
  updateMotorUI(currentMotor);
  updateSensorBtnUI(sensorEnabled);
  updateModeUI(autoMode);
  updateThresholds(data);

  if (sensorEnabled && data.espOnline) {
    const label = new Date().toLocaleTimeString("vi-VN", { hour12: false });
    const tSec = (Date.now() - startTimeMs) / 1000;

    history.push({ label, tSec, moisture: data.moisture });
    if (history.length > MAX_POINTS) history.shift();

    updateAnalysisAndChart();
  }
}

function startStream() {
  const es = new EventSource("/api/web/stream");
  es.onmessage = (event) => {
    try {
      const data = JSON.parse(event.data);
      applyServerState(data);
    } catch (err) {
      console.error("Loi doc du lieu SSE:", err);
    }
  };
  es.onerror = () => {
    setConnected(false, false);
  };
}

async function sendControl(payload) {
  try {
    const res = await fetch("/api/web/control", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (!res.ok) return;
    const data = await res.json();
    currentMotor = data.motor;
    sensorEnabled = data.sensorEnabled;
    autoMode = data.autoMode;
    updateMotorUI(currentMotor);
    updateSensorBtnUI(sensorEnabled);
    updateModeUI(autoMode);
    updateThresholds(data);
  } catch (err) {
    console.error("Loi gui lenh:", err);
  }
}

// ============================================================
// PHAN TICH XU HUONG & DU DOAN DONG (HOI QUY TUYEN TINH)
// ============================================================
function updateAnalysisAndChart() {
  const n = history.length;
  const dryThresh = parseFloat(document.getElementById("dryThresh").value) || 35;
  const wetThresh = parseFloat(document.getElementById("wetThresh").value) || 70;

  let slope = 0;
  let intercept = 0;

  if (n >= 4) {
    const windowData = history.slice(-16);
    const m = windowData.length;
    let sumX = 0, sumY = 0, sumXY = 0, sumXX = 0;

    for (const p of windowData) {
      sumX += p.tSec;
      sumY += p.moisture;
      sumXY += p.tSec * p.moisture;
      sumXX += p.tSec * p.tSec;
    }

    const denom = m * sumXX - sumX * sumX;
    if (Math.abs(denom) > 1e-6) {
      slope = (m * sumXY - sumX * sumY) / denom;
      intercept = (sumY - slope * sumX) / m;
    }
  }

  const slopePerMin = slope * 60;
  const trendEl = document.getElementById("trendText");
  const rateEl = document.getElementById("rateText");
  const predEl = document.getElementById("predText");

  if (n < 4) {
    trendEl.textContent = "Đang thu thập thêm mẫu...";
    rateEl.textContent = "--";
    predEl.textContent = `Cần thêm ${4 - n} mẫu nữa`;
  } else {
    rateEl.textContent = `${slopePerMin >= 0 ? "+" : ""}${slopePerMin.toFixed(2)} %/phút`;
    const last = history[n - 1];

    if (slopePerMin < -0.15) {
      trendEl.textContent = "Độ ẩm đang giảm (đất khô dần)";
      if (last.moisture <= dryThresh) {
        predEl.textContent = "Đã chạm ngưỡng khô, cần tưới ngay!";
      } else {
        const secToDry = (last.moisture - dryThresh) / Math.abs(slope);
        predEl.textContent = `Còn khoảng ${formatDuration(secToDry)} sẽ cần tưới (< ${dryThresh}%)`;
      }
    } else if (slopePerMin > 0.15) {
      trendEl.textContent = "Độ ẩm đang tăng (đang thấm nước)";
      if (last.moisture >= wetThresh) {
        predEl.textContent = "Đã đạt ngưỡng ẩm, có thể ngừng tưới";
      } else {
        const secToWet = (wetThresh - last.moisture) / slope;
        predEl.textContent = `Còn khoảng ${formatDuration(secToWet)} sẽ đạt ${wetThresh}%`;
      }
    } else {
      trendEl.textContent = "Độ ẩm ổn định";
      predEl.textContent = "Chưa có biến động đáng kể";
    }
  }

  const labels = history.map((p) => p.label);
  const actualData = history.map((p) => p.moisture);
  const predData = new Array(n).fill(null);

  if (n >= 4) {
    const last = history[n - 1];
    predData[n - 1] = last.moisture;

    for (let i = 1; i <= PREDICT_STEPS; i++) {
      const futureT = last.tSec + i * STEP_SEC;
      let futureVal = slope * futureT + intercept;
      futureVal = Math.max(0, Math.min(100, futureVal));
      labels.push(`+${(i * STEP_SEC).toFixed(1)}s`);
      actualData.push(null);
      predData.push(Number(futureVal.toFixed(2)));
    }
  }

  moistureChart.data.labels = labels;
  moistureChart.data.datasets[0].data = actualData;
  moistureChart.data.datasets[1].data = predData;
  moistureChart.update();
}

function formatDuration(seconds) {
  if (seconds < 60) return `${Math.round(seconds)} giây`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return `${mins} phút ${secs} giây`;
}

// ============================================================
// CAP NHAT GIAO DIEN & SU KIEN
// ============================================================
function setConnected(serverOk, espOk) {
  const badge = document.getElementById("connStatus");
  const text = document.getElementById("connText");
  if (!serverOk) {
    text.textContent = "Mất kết nối Server";
    badge.className = "badge offline";
  } else if (!espOk) {
    text.textContent = "Server OK - Chờ ESP32...";
    badge.className = "badge offline";
  } else {
    text.textContent = "ESP32 Đang Online";
    badge.className = "badge online";
  }
}

function updateMotorUI(on) {
  const badge = document.getElementById("motorBadge");
  badge.textContent = on ? "ĐANG BẬT" : "ĐANG TẮT";
  badge.className = `badge ${on ? "on" : "off"}`;
}

function updateSensorBtnUI(enabled) {
  document.getElementById("btnToggleSensor").textContent = enabled ? "Đang BẬT" : "Đang TẮT";
}

function updateModeUI(isAuto) {
  document.getElementById("modeAuto").classList.toggle("active", isAuto);
  document.getElementById("modeManual").classList.toggle("active", !isAuto);
  document.getElementById("autoConfig").classList.toggle("hidden", !isAuto);
  document.getElementById("manualControls").classList.toggle("hidden", isAuto);
}

document.getElementById("btnToggleSensor").addEventListener("click", () => {
  sendControl({ sensorEnabled: !sensorEnabled });
});

document.getElementById("modeAuto").addEventListener("click", () => {
  sendControl({ autoMode: true });
});

document.getElementById("modeManual").addEventListener("click", () => {
  sendControl({ autoMode: false });
});

document.getElementById("dryThresh").addEventListener("change", (e) => {
  sendControl({ dryThresh: parseFloat(e.target.value) || 35 });
});

document.getElementById("wetThresh").addEventListener("change", (e) => {
  sendControl({ wetThresh: parseFloat(e.target.value) || 70 });
});

document.getElementById("btnMotorOn").addEventListener("click", () => sendControl({ motor: true }));
document.getElementById("btnMotorOff").addEventListener("click", () => sendControl({ motor: false }));

// Ket noi SSE ngay khi mo trang
startStream();

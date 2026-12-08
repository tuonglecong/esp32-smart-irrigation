// ============================================================
// CAU HINH & TRANG THAI (SSE REAL-TIME - DO TRE THAP)
// ============================================================
const MAX_POINTS = 40;
const PREDICT_STEPS = 6;
const STEP_SEC = 0.5;

let autoMode = true;
let sensorEnabled = true;
let currentMotor = false;
let zoomY = true;
let chartMode = null; // "moisture" | "adc"
let lastData = null;

let history = [];
let startTimeMs = Date.now();

// ============================================================
// KHOI TAO BIEU DO MUOT & DEP (Chart.js)
// ============================================================
const canvas = document.getElementById("moistureChart");
const ctx = canvas.getContext("2d");

const areaGradient = ctx.createLinearGradient(0, 0, 0, 300);
areaGradient.addColorStop(0, "rgba(14, 165, 233, 0.32)");
areaGradient.addColorStop(1, "rgba(14, 165, 233, 0.0)");

const moistureChart = new Chart(ctx, {
  type: "line",
  data: {
    labels: [],
    datasets: [
      {
        label: "Độ ẩm thực tế (%)",
        data: [],
        borderColor: "#0284c7",
        borderWidth: 2.5,
        backgroundColor: areaGradient,
        fill: true,
        tension: 0.35,
        pointRadius: 2.5,
        pointHoverRadius: 5,
        pointBackgroundColor: "#0284c7"
      },
      {
        label: "Đường dự đoán (%)",
        data: [],
        borderColor: "#f59e0b",
        borderWidth: 2,
        borderDash: [6, 5],
        fill: false,
        tension: 0.2,
        pointRadius: 2,
        pointBackgroundColor: "#f59e0b"
      }
    ]
  },
  options: {
    responsive: true,
    maintainAspectRatio: false,
    animation: { duration: 220, easing: "easeOutQuart" },
    interaction: { mode: "index", intersect: false },
    plugins: {
      legend: {
        labels: { usePointStyle: true, boxWidth: 8, color: "#334155", font: { weight: "600" } }
      }
    },
    scales: {
      x: {
        grid: { display: false },
        ticks: { maxTicksLimit: 8, color: "#64748b" }
      },
      y: {
        min: 0,
        max: 100,
        grid: { color: "rgba(148, 163, 184, 0.18)" },
        ticks: { color: "#64748b", callback: (v) => `${v}%` }
      }
    }
  }
});

// ============================================================
// NHAN DU LIEU TUC THI QUA SSE (/api/web/stream)
// ============================================================
function updateConfigInputs(data) {
  const fields = [
    ["adcDry", data.adcDry],
    ["adcWet", data.adcWet],
    ["dryThresh", data.dryThresh],
    ["wetThresh", data.wetThresh]
  ];
  for (const [id, val] of fields) {
    const el = document.getElementById(id);
    if (!el || document.activeElement === el) continue;
    el.value = typeof val === "number" ? val : "";
  }
}

function renderState(data) {
  lastData = data;
  setConnected(true, data.espOnline);
  sensorEnabled = data.sensorEnabled;
  currentMotor = data.motor;
  autoMode = data.autoMode;

  const hasPct = data.calibrated && typeof data.moisture === "number";
  document.getElementById("moistureVal").textContent = hasPct ? data.moisture.toFixed(2) : "--";
  document.getElementById("moistureBar").style.width = hasPct
    ? `${Math.max(0, Math.min(100, data.moisture))}%`
    : "0%";
  document.getElementById("moistureErrText").textContent = hasPct
    ? `Sai số thống kê (95% CI): ±${(data.moistureErr ?? 0).toFixed(2)}%`
    : "Chưa hiệu chuẩn — biểu đồ đang hiển thị ADC thực để thấy dao động nhiễu";

  document.getElementById("rawAdcVal").textContent = typeof data.rawAdc === "number"
    ? `${data.rawAdc.toFixed(1)} ± ${(data.rawStd ?? 0).toFixed(2)}`
    : "--";
  document.getElementById("sensorFault").classList.toggle("hidden", !data.sensorFault);

  const calEl = document.getElementById("calibStatus");
  if (data.samplingTarget) {
    const label = data.samplingTarget === "dry" ? "KHÔ" : "ƯỚT";
    calEl.textContent = `Đang thu mẫu thống kê ${label}: ${data.samplingCount}/${data.samplingNeeded} (lọc ngoại lai IQR)...`;
  } else if (data.calibError) {
    calEl.textContent = `⚠ ${data.calibError}`;
  } else if (data.calibrated) {
    calEl.textContent = `Đã hiệu chuẩn: KHÔ ${data.adcDry} (±${data.dryStd}) | ƯỚT ${data.adcWet} (±${data.wetStd})`;
  } else {
    const parts = [];
    if (typeof data.adcDry === "number") parts.push(`KHÔ ${data.adcDry} (±${data.dryStd})`);
    if (typeof data.adcWet === "number") parts.push(`ƯỚT ${data.adcWet} (±${data.wetStd})`);
    calEl.textContent = parts.length
      ? `Đã có ${parts.join(", ")} — cần thu mẫu đầu còn lại để tính %.`
      : "Chưa có vùng hiệu chuẩn thống kê (IQR). Bấm Thu mẫu KHÔ khi để khô và Thu mẫu ƯỚT khi nhúng nước.";
  }

  updateMotorUI(currentMotor);
  updateSensorBtnUI(sensorEnabled);
  updateModeUI(autoMode);
  updateConfigInputs(data);
}

function applyServerState(data) {
  renderState(data);

  if (sensorEnabled && data.espOnline && typeof data.rawAdc === "number") {
    const mode = data.calibrated && typeof data.moisture === "number" ? "moisture" : "adc";
    if (chartMode !== mode) {
      chartMode = mode;
      history = [];
    }
    const label = new Date().toLocaleTimeString("vi-VN", { hour12: false });
    const tSec = (Date.now() - startTimeMs) / 1000;
    const val = mode === "moisture" ? data.moisture : data.rawAdc;

    history.push({ label, tSec, val });
    if (history.length > MAX_POINTS) history.shift();

    updateAnalysisAndChart(data);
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
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (data.error) alert(data.error);
      return;
    }
    renderState(data);
  } catch (err) {
    console.error("Loi gui lenh:", err);
  }
}

// ============================================================
// PHAN TICH XU HUONG & BIEU DO THUC TE (HOI QUY TUYEN TINH)
// ============================================================
function updateAnalysisAndChart(data) {
  const n = history.length;
  const isPct = chartMode === "moisture";
  const dryThresh = parseFloat(document.getElementById("dryThresh").value) || 35;
  const wetThresh = parseFloat(document.getElementById("wetThresh").value) || 70;

  let slope = 0;
  let intercept = 0;

  if (isPct && n >= 4) {
    const windowData = history.slice(-16);
    const m = windowData.length;
    let sumX = 0, sumY = 0, sumXY = 0, sumXX = 0;

    for (const p of windowData) {
      sumX += p.tSec;
      sumY += p.val;
      sumXY += p.tSec * p.val;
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

  if (!isPct) {
    trendEl.textContent = "Đang đo ADC thô thực tế";
    rateEl.textContent = `Nhiễu σ = ${(data?.rawStd ?? 0).toFixed(2)} ADC`;
    predEl.textContent = "Hoàn tất thu mẫu KHÔ & ƯỚT để dự đoán %";
  } else if (n < 4) {
    trendEl.textContent = "Đang thu thập thêm mẫu...";
    rateEl.textContent = "--";
    predEl.textContent = `Cần thêm ${4 - n} mẫu nữa`;
  } else {
    rateEl.textContent = `${slopePerMin >= 0 ? "+" : ""}${slopePerMin.toFixed(2)} %/phút`;
    const last = history[n - 1];
    const noiseFloor = Math.max(0.15, (data?.moistureErr ?? 0) * 0.5);

    if (slopePerMin < -noiseFloor) {
      trendEl.textContent = "Độ ẩm đang giảm (đất khô dần)";
      if (last.val <= dryThresh) {
        predEl.textContent = "Đã chạm ngưỡng khô, cần tưới ngay!";
      } else {
        const secToDry = (last.val - dryThresh) / Math.abs(slope);
        predEl.textContent = `Còn khoảng ${formatDuration(secToDry)} sẽ cần tưới (< ${dryThresh}%)`;
      }
    } else if (slopePerMin > noiseFloor) {
      trendEl.textContent = "Độ ẩm đang tăng (đang thấm nước)";
      if (last.val >= wetThresh) {
        predEl.textContent = "Đã đạt ngưỡng ẩm, có thể ngừng tưới";
      } else {
        const secToWet = (wetThresh - last.val) / slope;
        predEl.textContent = `Còn khoảng ${formatDuration(secToWet)} sẽ đạt ${wetThresh}%`;
      }
    } else {
      trendEl.textContent = "Độ ẩm ổn định (trong vùng nhiễu)";
      predEl.textContent = "Chưa có biến động vượt sai số đo";
    }
  }

  const labels = history.map((p) => p.label);
  const actualData = history.map((p) => p.val);
  const predData = new Array(n).fill(null);

  if (isPct && n >= 4) {
    const last = history[n - 1];
    predData[n - 1] = last.val;

    for (let i = 1; i <= PREDICT_STEPS; i++) {
      const futureT = last.tSec + i * STEP_SEC;
      let futureVal = slope * futureT + intercept;
      futureVal = Math.max(0, Math.min(100, futureVal));
      labels.push(`+${(i * STEP_SEC).toFixed(1)}s`);
      actualData.push(null);
      predData.push(Number(futureVal.toFixed(2)));
    }
  }

  document.getElementById("chartTitle").textContent = isPct
    ? "Biểu Đồ Độ Ẩm Thực Tế (%) & Đường Dự Đoán"
    : "Biểu Đồ Tín Hiệu ADC Thực (Chưa Hiệu Chuẩn)";

  moistureChart.data.datasets[0].label = isPct ? "Độ ẩm thực tế (%)" : "ADC thô thực tế";
  moistureChart.data.datasets[1].hidden = !isPct;

  const yScale = moistureChart.options.scales.y;
  yScale.ticks.callback = (v) => (isPct ? `${Number(v).toFixed(zoomY ? 1 : 0)}%` : `${Math.round(v)}`);

  if (zoomY && n > 0) {
    const vals = actualData.filter((v) => v !== null);
    const lo = Math.min(...vals);
    const hi = Math.max(...vals);
    const span = hi - lo;
    const pad = isPct ? Math.max(0.5, span * 0.25) : Math.max(10, span * 0.25);
    yScale.min = Math.max(0, Number((lo - pad).toFixed(2)));
    yScale.max = Math.min(isPct ? 100 : 4095, Number((hi + pad).toFixed(2)));
  } else {
    yScale.min = 0;
    yScale.max = isPct ? 100 : 4095;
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

document.getElementById("adcDry").addEventListener("change", (e) => {
  const val = parseFloat(e.target.value);
  if (Number.isFinite(val)) sendControl({ adcDry: val });
});

document.getElementById("adcWet").addEventListener("change", (e) => {
  const val = parseFloat(e.target.value);
  if (Number.isFinite(val)) sendControl({ adcWet: val });
});

document.getElementById("btnCalDry").addEventListener("click", () => sendControl({ calibrate: "dry" }));
document.getElementById("btnCalWet").addEventListener("click", () => sendControl({ calibrate: "wet" }));

document.getElementById("btnZoomY").addEventListener("click", () => {
  zoomY = !zoomY;
  document.getElementById("btnZoomY").textContent = zoomY ? "Zoom sát: BẬT" : "Zoom sát: TẮT";
  if (history.length) updateAnalysisAndChart(lastData);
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

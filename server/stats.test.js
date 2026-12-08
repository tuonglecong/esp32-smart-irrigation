const assert = require("assert");
const http = require("http");
const { server, statsIQR, state } = require("./server");

function req(port, method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        headers: data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}
      },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          let json = null;
          try { json = JSON.parse(raw); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, json, raw });
        });
      }
    );
    r.on("error", reject);
    if (data) r.write(data);
    r.end();
  });
}

async function run() {
  // 1. Unit check: IQR rejects outliers
  const st = statsIQR([3000, 3002, 2998, 3001, 2999, 3003, 2997, 3000, 1200, 4095]);
  assert.strictEqual(st.outliers, 2);
  assert.ok(Math.abs(st.mean - 3000) < 0.5);
  assert.ok(st.std > 1 && st.std < 3);

  // 2. Uncalibrated initial state
  assert.strictEqual(state.calibrated, false);
  assert.strictEqual(state.adcDry, null);
  assert.strictEqual(state.adcWet, null);

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    // Offline calibration rejected
    const offCal = await req(port, "POST", "/api/web/control", { calibrate: "dry" });
    assert.strictEqual(offCal.status, 400);

    // Sync before calibration -> rawAdc live, moisture null, motor stays false
    await req(port, "POST", "/api/esp/sync", { rawAdc: 3100.4, rawStd: 2.1 });
    let s = (await req(port, "GET", "/api/web/status")).json;
    assert.strictEqual(s.calibrated, false);
    assert.strictEqual(s.moisture, null);
    assert.strictEqual(s.motor, false);

    // Start DRY sampling (15 samples with 1 spike)
    assert.strictEqual((await req(port, "POST", "/api/web/control", { calibrate: "dry" })).status, 200);
    const drySeq = [3200, 3204, 3196, 3202, 3198, 3201, 3199, 4095, 3203, 3197, 3200, 3202, 3198, 3201, 3199];
    for (const v of drySeq) await req(port, "POST", "/api/esp/sync", { rawAdc: v, rawStd: 2.0 });
    s = (await req(port, "GET", "/api/web/status")).json;
    assert.strictEqual(s.samplingTarget, null);
    assert.ok(Math.abs(s.adcDry - 3200) < 2, `Expected adcDry ~3200, got ${s.adcDry}`);
    assert.strictEqual(s.calibrated, false);

    // Overlapping WET sampling rejected
    assert.strictEqual((await req(port, "POST", "/api/web/control", { calibrate: "wet" })).status, 200);
    for (let i = 0; i < 15; i++) await req(port, "POST", "/api/esp/sync", { rawAdc: 3180 + (i % 3), rawStd: 1.5 });
    s = (await req(port, "GET", "/api/web/status")).json;
    assert.strictEqual(s.calibrated, false);
    assert.ok(s.calibError && s.calibError.includes("qua hep"));

    // Valid WET sampling
    assert.strictEqual((await req(port, "POST", "/api/web/control", { calibrate: "wet" })).status, 200);
    const wetSeq = [1400, 1403, 1397, 1402, 1398, 1401, 1399, 200, 1404, 1396, 1400, 1401, 1399, 1402, 1398];
    for (const v of wetSeq) await req(port, "POST", "/api/esp/sync", { rawAdc: v, rawStd: 2.0 });
    s = (await req(port, "GET", "/api/web/status")).json;
    assert.strictEqual(s.calibrated, true);
    assert.ok(Math.abs(s.adcWet - 1400) < 2, `Expected adcWet ~1400, got ${s.adcWet}`);

    // Real micro-fluctuation preserved at 0.01% + uncertainty computed
    await req(port, "POST", "/api/esp/sync", { rawAdc: 2300.0, rawStd: 2.5 });
    const m1 = (await req(port, "GET", "/api/web/status")).json;
    await req(port, "POST", "/api/esp/sync", { rawAdc: 2303.6, rawStd: 2.5 });
    const m2 = (await req(port, "GET", "/api/web/status")).json;
    assert.ok(m1.moisture > 49 && m1.moisture < 51);
    assert.notStrictEqual(m1.moisture, m2.moisture, "Small electrical fluctuation must be reflected");
    assert.ok(m2.moistureErr > 0 && m2.moistureErr < 5);

    // Static file sets no-cache
    const page = await req(port, "GET", "/");
    assert.strictEqual(page.status, 200);
    assert.strictEqual(page.headers["cache-control"], "no-cache");

    console.log("ALL STATS & SERVER TESTS PASSED");
  } finally {
    server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

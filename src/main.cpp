#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>

// ============================================================
// 1. CAU HINH PHAN CUNG, WIFI & SERVER (HO TRO CA HTTP & HTTPS)
// ============================================================
const char* WIFI_SSID  = "The Class Phong Lanh";
const char* WIFI_PASS  = "12341234";
// Khi chay cuc bo: "http://192.168.1.140:3000/api/esp/sync"
// Khi len Cloud 24/7 (Render/Railway): "https://ten-app-cua-ban.onrender.com/api/esp/sync"
const char* SERVER_URL = "https://esp32-smart-irrigation-f6bz.onrender.com/api/esp/sync";

const int PIN_SENSOR = 34; // Chan Analog doc cam bien do am dat (ADC1)
const int PIN_MOTOR  = 26; // Chan dieu khien Relay / Motor

const unsigned long SYNC_INTERVAL_MS = 500; // Cap nhat nhanh 0.5 giay/lan

bool motorState = false;
unsigned long lastSyncMs = 0;
unsigned long lastOkMs = 0;
unsigned long lastWifiAttemptMs = 0;

WiFiClient       httpClient;
WiFiClientSecure httpsClient;

// ============================================================
// 2. DOC CAM BIEN BANG TRUNG BINH CAT NGOAI LAI (20 MAU) & DO LECH CHUAN
// ============================================================
void docAdcThongKe(float &meanOut, float &stdOut) {
  const int N = 20;
  const int TRIM = 3; // Bo 3 mau nho nhat va 3 mau lon nhat (loai xung nhieu EMI)
  int a[N];
  for (int i = 0; i < N; i++) {
    a[i] = analogRead(PIN_SENSOR);
    delay(1);
  }
  for (int i = 1; i < N; i++) {
    int key = a[i];
    int j = i - 1;
    while (j >= 0 && a[j] > key) {
      a[j + 1] = a[j];
      j--;
    }
    a[j + 1] = key;
  }
  const int M = N - 2 * TRIM;
  float sum = 0.0f;
  for (int i = TRIM; i < N - TRIM; i++) sum += a[i];
  meanOut = sum / M;

  float varSum = 0.0f;
  for (int i = TRIM; i < N - TRIM; i++) {
    float d = a[i] - meanOut;
    varSum += d * d;
  }
  stdOut = sqrtf(varSum / (M - 1));
}

void dieuKhienMotor(bool bat) {
  if (motorState != bat) {
    motorState = bat;
    digitalWrite(PIN_MOTOR, bat ? HIGH : LOW);
    Serial.printf("[MOTOR] Trang thai moi: %s\n", bat ? "BAT (ON)" : "TAT (OFF)");
  }
}

// ============================================================
// 3. DONG BO DU LIEU NHANH VOI SERVER (HTTP HOAC HTTPS)
// ============================================================
void dongBoVoiServer() {
  if (WiFi.status() != WL_CONNECTED) return;

  float rawAdc = 0.0f, rawStd = 0.0f;
  docAdcThongKe(rawAdc, rawStd);
  Serial.printf("[SENSOR] raw=%.1f  std=%.2f\n", rawAdc, rawStd);

  HTTPClient http;
  http.setReuse(true);
  http.setTimeout(1500);

  String url = String(SERVER_URL);
  bool ok = url.startsWith("https://")
    ? http.begin(httpsClient, url)
    : http.begin(httpClient, url);

  if (!ok) return;

  http.addHeader("Content-Type", "application/json");
  String payload = "{\"rawAdc\":" + String(rawAdc, 1) + ",\"rawStd\":" + String(rawStd, 2) + "}";
  int code = http.POST(payload);

  if (code == 200) {
    lastOkMs = millis();
    String res = http.getString();
    if (res.indexOf("\"motor\":true") >= 0)  dieuKhienMotor(true);
    if (res.indexOf("\"motor\":false") >= 0) dieuKhienMotor(false);
  } else {
    Serial.printf("[HTTP] Loi gui du lieu: %d\n", code);
  }
  http.end();
}

void setup() {
  Serial.begin(115200);
  pinMode(PIN_SENSOR, INPUT);
  pinMode(PIN_MOTOR, OUTPUT);
  digitalWrite(PIN_MOTOR, LOW);
  dieuKhienMotor(false);
  analogReadResolution(12);
  analogSetPinAttenuation(PIN_SENSOR, ADC_11db);

  // Cho phep ket noi HTTPS voi Cloud (Render/Railway/VPS) khong can nap chung chi thu cong
  httpsClient.setInsecure();

  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false); // Tat che do ngu WiFi de giam do tre
  WiFi.begin(WIFI_SSID, WIFI_PASS);

  Serial.print("Dang ket noi WiFi");
  while (WiFi.status() != WL_CONNECTED) {
    delay(300);
    Serial.print(".");
  }
  Serial.println("\nDa ket noi WiFi! IP ESP32: " + WiFi.localIP().toString());
}

void loop() {
  unsigned long now = millis();
  if (WiFi.status() != WL_CONNECTED) {
    if (now - lastWifiAttemptMs >= 5000) {
      lastWifiAttemptMs = now;
      Serial.println("[WIFI] Mat ket noi, dang ket noi lai...");
      WiFi.reconnect();
    }
  }
  if (motorState && now - lastOkMs > 10000) {
    Serial.println("[SAFE] Mat ket noi server > 10s -> TAT MOTOR");
    dieuKhienMotor(false);
  }
  if (now - lastSyncMs >= SYNC_INTERVAL_MS) {
    lastSyncMs = now;
    dongBoVoiServer();
  }
}

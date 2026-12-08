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

const int ADC_DRY = 4095;  // Gia tri khi dat kho (0%)
const int ADC_WET = 1200;  // Gia tri khi dat uot (100%)

const unsigned long SYNC_INTERVAL_MS = 500; // Cap nhat nhanh 0.5 giay/lan

bool motorState = false;
float smoothMoisture = -1.0;
unsigned long lastSyncMs = 0;

WiFiClient       httpClient;
WiFiClientSecure httpsClient;

// ============================================================
// 2. CAC HAM DOC CAM BIEN (NHANH + LOC NHIEU MUOT) & MOTOR
// ============================================================
int docAdcNhanh() {
  long tong = 0;
  for (int i = 0; i < 5; i++) {
    tong += analogRead(PIN_SENSOR);
    delay(2);
  }
  return tong / 5;
}

float tinhPhanTramDoAm(int adc) {
  float pct = (float)(ADC_DRY - adc) * 100.0f / (float)(ADC_DRY - ADC_WET);
  if (pct < 0.0f)   pct = 0.0f;
  if (pct > 100.0f) pct = 100.0f;

  // Loc muot EMA de so lieu khong nhay giat nhung van phan hoi nhanh
  if (smoothMoisture < 0.0f) {
    smoothMoisture = pct;
  } else {
    smoothMoisture = smoothMoisture * 0.6f + pct * 0.4f;
  }
  return smoothMoisture;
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

  int rawAdc     = docAdcNhanh();
  float moisture = tinhPhanTramDoAm(rawAdc);

  HTTPClient http;
  http.setReuse(true);
  http.setTimeout(1500);

  String url = String(SERVER_URL);
  bool ok = url.startsWith("https://")
    ? http.begin(httpsClient, url)
    : http.begin(httpClient, url);

  if (!ok) return;

  http.addHeader("Content-Type", "application/json");
  String payload = "{\"rawAdc\":" + String(rawAdc) + ",\"moisture\":" + String(moisture, 1) + "}";
  int code = http.POST(payload);

  if (code == 200) {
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
  dieuKhienMotor(false);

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
  if (millis() - lastSyncMs >= SYNC_INTERVAL_MS) {
    lastSyncMs = millis();
    dongBoVoiServer();
  }
}

#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <Preferences.h>
#include <math.h>

// ============================================================
// 1. CAU HINH PHAN CUNG, WIFI & SERVER (HO TRO CA HTTP & HTTPS)
// ============================================================
const char* WIFI_SSID  = "The Class Phong Lanh";
const char* WIFI_PASS  = "12341234";
const char* SERVER_URL = "https://esp32-smart-irrigation-f6bz.onrender.com/api/esp/sync";

const int PIN_SENSOR = 34; // Chan Analog doc cam bien do am dat (ADC1)
const int PIN_MOTOR  = 26; // Chan dieu khien Relay / Motor

const unsigned long SYNC_INTERVAL_MS = 500; // Cap nhat nhanh 0.5 giay/lan

// Nguong dien ap mac dinh (mV) theo hieu chuan eFuse cua ESP32
const float DEFAULT_MV_DRY = 2850.0f;
const float DEFAULT_MV_WET = 1150.0f;

float mvDry = DEFAULT_MV_DRY;
float mvWet = DEFAULT_MV_WET;
float lastSavedDry = DEFAULT_MV_DRY;
float lastSavedWet = DEFAULT_MV_WET;

int dryExpandStreak = 0;
int wetExpandStreak = 0;

// Bo loc Kalman 1D tinh do am thuc va giam nhieu xung
bool kalmanInit = false;
float kalmanEst = 0.0f;
float kalmanP   = 25.0f;

bool motorState = false;
unsigned long lastSyncMs = 0;
unsigned long lastOkMs = 0;
unsigned long lastWifiAttemptMs = 0;

Preferences prefs;
WiFiClient       httpClient;
WiFiClientSecure httpsClient;

// ============================================================
// 2. DO THONG KE (25 MAU mV + IQR LOAI NGOAI LAI + KALMAN 1D)
// ============================================================
void docCamBienThongKe(int &rawAdcOut, float &mvMeanOut, float &mvStdOut) {
  const int N = 25;
  int mv[N];
  long rawSum = 0;

  for (int i = 0; i < N; i++) {
    rawSum += analogRead(PIN_SENSOR);
    mv[i] = (int)analogReadMilliVolts(PIN_SENSOR);
    delay(1);
  }
  rawAdcOut = (int)(rawSum / N);

  // Sap xep tang dan de tinh tu phan vi IQR
  for (int i = 1; i < N; i++) {
    int key = mv[i];
    int j = i - 1;
    while (j >= 0 && mv[j] > key) {
      mv[j + 1] = mv[j];
      j--;
    }
    mv[j + 1] = key;
  }

  float q1 = (float)mv[6];
  float q3 = (float)mv[18];
  float iqr = q3 - q1;
  float lo = q1 - 1.5f * iqr;
  float hi = q3 + 1.5f * iqr;

  float sum = 0.0f;
  int count = 0;
  for (int i = 0; i < N; i++) {
    if (mv[i] >= lo && mv[i] <= hi) {
      sum += mv[i];
      count++;
    }
  }
  if (count == 0) {
    mvMeanOut = (float)mv[N / 2];
    mvStdOut = 0.0f;
    return;
  }

  mvMeanOut = sum / count;
  if (count > 1) {
    float varSum = 0.0f;
    for (int i = 0; i < N; i++) {
      if (mv[i] >= lo && mv[i] <= hi) {
        float d = mv[i] - mvMeanOut;
        varSum += d * d;
      }
    }
    mvStdOut = sqrtf(varSum / (count - 1));
  } else {
    mvStdOut = 0.0f;
  }
}

float locKalman(float z, float stdMeas) {
  if (!kalmanInit) {
    kalmanEst = z;
    kalmanP = 25.0f;
    kalmanInit = true;
    return kalmanEst;
  }
  float R = fmaxf(stdMeas * stdMeas, 4.0f);
  float Q = 16.0f;
  float pPred = kalmanP + Q;
  float K = pPred / (pPred + R);
  kalmanEst = kalmanEst + K * (z - kalmanEst);
  kalmanP = (1.0f - K) * pPred;
  return kalmanEst;
}

void luuKhoangDo() {
  prefs.begin("irrig", false);
  prefs.putFloat("mvDry", mvDry);
  prefs.putFloat("mvWet", mvWet);
  prefs.end();
  lastSavedDry = mvDry;
  lastSavedWet = mvWet;
}

void capNhatKhoangDo(float mv, float mvStd) {
  // Chi chap nhan tin hieu vat ly hop le & on dinh (tranh nhieu 50Hz khi rut day)
  if (mv <= 150.0f || mv >= 3250.0f || mvStd >= 40.0f) {
    dryExpandStreak = 0;
    wetExpandStreak = 0;
    return;
  }

  if (mv > mvDry + 15.0f) {
    dryExpandStreak++;
    wetExpandStreak = 0;
    if (dryExpandStreak >= 5) {
      float cand = mvDry * 0.7f + mv * 0.3f;
      if (cand - mvWet >= 200.0f) {
        mvDry = cand;
        if (fabsf(mvDry - lastSavedDry) >= 25.0f) luuKhoangDo();
      }
      dryExpandStreak = 0;
    }
  } else if (mv < mvWet - 15.0f) {
    wetExpandStreak++;
    dryExpandStreak = 0;
    if (wetExpandStreak >= 5) {
      float cand = mvWet * 0.7f + mv * 0.3f;
      if (mvDry - cand >= 200.0f) {
        mvWet = cand;
        if (fabsf(mvWet - lastSavedWet) >= 25.0f) luuKhoangDo();
      }
      wetExpandStreak = 0;
    }
  } else {
    dryExpandStreak = 0;
    wetExpandStreak = 0;
  }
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

  int rawAdc = 0;
  float mvMean = 0.0f, mvStd = 0.0f;
  docCamBienThongKe(rawAdc, mvMean, mvStd);

  float mvFiltered = locKalman(mvMean, mvStd);
  capNhatKhoangDo(mvFiltered, mvStd);

  float moisture = (mvDry - mvFiltered) * 100.0f / (mvDry - mvWet);
  if (moisture < 0.0f) moisture = 0.0f;
  if (moisture > 100.0f) moisture = 100.0f;

  Serial.printf("[SENSOR] adc=%d mv=%.1f std=%.2f range=[%.0f..%.0f] pct=%.2f%%\n",
                rawAdc, mvMean, mvStd, mvWet, mvDry, moisture);

  HTTPClient http;
  http.setReuse(true);
  http.setTimeout(1500);

  String url = String(SERVER_URL);
  bool ok = url.startsWith("https://")
    ? http.begin(httpsClient, url)
    : http.begin(httpClient, url);

  if (!ok) return;

  http.addHeader("Content-Type", "application/json");
  String payload = "{\"rawAdc\":" + String(rawAdc) + ",\"moisture\":" + String(moisture, 2) + "}";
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
  analogReadResolution(12);
  analogSetPinAttenuation(PIN_SENSOR, ADC_11db);

  // Nap khoang do KHO/UOT da luu trong bo nho NVS Flash
  prefs.begin("irrig", true);
  float savedDry = prefs.getFloat("mvDry", DEFAULT_MV_DRY);
  float savedWet = prefs.getFloat("mvWet", DEFAULT_MV_WET);
  prefs.end();
  if (savedDry - savedWet >= 200.0f) {
    mvDry = savedDry;
    mvWet = savedWet;
    lastSavedDry = mvDry;
    lastSavedWet = mvWet;
  }

  httpsClient.setInsecure();

  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.begin(WIFI_SSID, WIFI_PASS);

  Serial.print("Dang ket noi WiFi");
  while (WiFi.status() != WL_CONNECTED) {
    delay(300);
    Serial.print(".");
  }
  Serial.println("\nDa ket noi WiFi! IP ESP32: " + WiFi.localIP().toString());
}

void loop() {
  if (Serial.available()) {
    char c = (char)Serial.read();
    if (c == 'r' || c == 'R') {
      mvDry = DEFAULT_MV_DRY;
      mvWet = DEFAULT_MV_WET;
      lastSavedDry = mvDry;
      lastSavedWet = mvWet;
      prefs.begin("irrig", false);
      prefs.clear();
      prefs.end();
      Serial.println("[CALIB] Da reset khoang do ve mac dinh (1150..2850 mV)");
    }
  }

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

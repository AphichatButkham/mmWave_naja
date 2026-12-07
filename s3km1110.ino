#include <U8g2lib.h>
#include <string.h>
#include <stdlib.h>
#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEUtils.h>
#include <BLE2902.h>
#include <Preferences.h>

// ================= ตั้งค่า =================
#define SEPARATE_PINS  true
#define BUZZER_BEEP    true
#define DEBUG_RAW      false
#define RADAR_BAUD     115200

#define DETECT_MODE    2
// 0 = OT2 อย่างเดียว
// 1 = UART อย่างเดียว
// 2 = OT2 หรือ UART อย่างใดอย่างหนึ่ง

// ระยะตรวจจับตามสเปก S3KM1110
const int MIN_RANGE_CM = 1;
const int MAX_RANGE_CM = 800;

// เวลาประมวลผล
const unsigned long CONFIRM_MS = 500;
const unsigned long HOLD_MS = 1000;
const unsigned long RANGE_TIMEOUT_MS = 1500;
const unsigned long DISPLAY_INTERVAL_MS = 100;
const unsigned long SERIAL_INTERVAL_MS = 1000;
const unsigned long BLE_INTERVAL_MS = 500;   // ส่งข้อมูลขึ้นเว็บทุก 0.5 วินาที

// ================= Detection Zone (ตั้งค่าจากหน้าเว็บได้) =================
// นับว่า "พบคน" เฉพาะเมื่อระยะอยู่ระหว่าง zoneMinCm - zoneMaxCm (เซนติเมตร)
// ค่าถูกบันทึกลงหน่วยความจำ (NVS) จึงไม่หายเมื่อปิดเครื่อง
const int   ZONE_GAP_CM  = 10;     // ช่วงต้องกว้างอย่างน้อย 10 ซม.
const int   ZONE_HYST_CM = 10;     // กันสถานะกระตุกตรงขอบโซน
const float EMA_ALPHA    = 0.3f;   // ตัวกรองความนิ่งของระยะ (0.1 - 0.5)

volatile int  zoneMinCm = MIN_RANGE_CM;
volatile int  zoneMaxCm = MAX_RANGE_CM;
volatile bool zoneSavePending = false;
float filteredDist = 0;
Preferences prefs;
BLECharacteristic* pCharConfig = NULL;

void setZone(int a, int b) {
  if (a < MIN_RANGE_CM) a = MIN_RANGE_CM;
  if (a > MAX_RANGE_CM - ZONE_GAP_CM) a = MAX_RANGE_CM - ZONE_GAP_CM;
  if (b > MAX_RANGE_CM) b = MAX_RANGE_CM;
  if (b < a + ZONE_GAP_CM) b = a + ZONE_GAP_CM;
  zoneMinCm = a;
  zoneMaxCm = b;
  zoneSavePending = true;
}

void publishZoneBle() {
  if (!pCharConfig) return;
  char buf[16];
  snprintf(buf, sizeof(buf), "%d,%d", (int)zoneMinCm, (int)zoneMaxCm);
  pCharConfig->setValue(buf);
}

void printZone() {
  Serial.printf("CFG,%d,%d\n", (int)zoneMinCm, (int)zoneMaxCm);
}

void loadZone() {
  prefs.begin("radar", false);
  setZone(prefs.getInt("zmin", MIN_RANGE_CM), prefs.getInt("zmax", MAX_RANGE_CM));
  zoneSavePending = false;
}

void saveZoneIfNeeded() {
  if (!zoneSavePending) return;
  zoneSavePending = false;
  prefs.putInt("zmin", zoneMinCm);
  prefs.putInt("zmax", zoneMaxCm);
  printZone();   // ตอบกลับให้หน้าเว็บรู้ว่าบอร์ดรับค่าแล้ว
}

// ================= BLE =================
#define BLE_NAME        "ESP32_RADAR"
#define SERVICE_UUID    "d4a20000-1000-4bbb-9000-00a1b2c3d4e5"
#define CHAR_TELEMETRY  "d4a20001-1000-4bbb-9000-00a1b2c3d4e5"
#define CHAR_CONFIG     "d4a20002-1000-4bbb-9000-00a1b2c3d4e5"   // อ่าน/เขียนโซน "min,max" (ซม.)

BLEServer* pServer = NULL;
BLECharacteristic* pCharTelemetry = NULL;
bool deviceConnected = false;

class MyServerCallbacks : public BLEServerCallbacks {
  void onConnect(BLEServer* s) {
    deviceConnected = true;
    Serial.println("BLE: Connected");
  }
  void onDisconnect(BLEServer* s) {
    deviceConnected = false;
    Serial.println("BLE: Disconnected");
    s->startAdvertising();
  }
};

class ConfigCallbacks : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic* ch) {
    auto v = ch->getValue();
    int a, b;
    if (sscanf(v.c_str(), "%d,%d", &a, &b) == 2) {
      setZone(a, b);
      publishZoneBle();
    }
  }
};

// ================= Pins =================
#define OLED_SDA    6
#define OLED_SCL    7
#define RADAR_RX    4
#define RADAR_TX    5
#define RADAR_OT2   3
#define BUZZER_PIN  0
#define LED_PIN     (SEPARATE_PINS ? 1 : 0)

// ================= OLED =================
U8G2_SSD1306_128X64_NONAME_F_SW_I2C u8g2(
  U8G2_R0, OLED_SCL, OLED_SDA, U8X8_PIN_NONE
);

// ================= UART Radar =================
HardwareSerial RadarSerial(1);

char lineBuf[64];
uint8_t lineLen = 0;

int distanceCm = 0;
bool uartOn = false;

unsigned long lastRangeMs = 0;
unsigned long lastByteMs = 0;

// ================= State =================
bool personDetected = false;
bool lastPersonState = false;
bool outZoneFlag = false;
bool lastOt2 = false;   // เก็บค่า OT2 ล่าสุดไว้ส่งขึ้น BLE

bool candidateTiming = false;
bool hasSeen = false;

unsigned long candidateSince = 0;
unsigned long lastSeenMs = 0;

// ================= UART Parser =================
void handleLine(const char* s) {

  if (DEBUG_RAW) {
    Serial.print("[RADAR] ");
    Serial.println(s);
  }

  if (strcmp(s, "ON") == 0) {
    uartOn = true;
    return;
  }

  if (strcmp(s, "OFF") == 0) {
    uartOn = false;
    distanceCm = 0;
    lastRangeMs = 0;
    return;
  }

  // รองรับ Range 123, Range:123, Range=123
  if (strncmp(s, "Range", 5) == 0) {

    const char* p = s + 5;

    while (*p && (*p < '0' || *p > '9')) {
      p++;
    }

    if (*p) {
      long v = strtol(p, NULL, 10);

      if (v > 0 && v <= 30000) {
        unsigned long now = millis();

        // เริ่มกรองใหม่ถ้าข้อมูลขาดหายไปนาน
        if (lastRangeMs == 0 || now - lastRangeMs > RANGE_TIMEOUT_MS) {
          filteredDist = (float)v;
        } else {
          filteredDist = EMA_ALPHA * v + (1.0f - EMA_ALPHA) * filteredDist;
        }

        distanceCm = (int)(filteredDist + 0.5f);
        lastRangeMs = now;
      }
    }
  }
}

// ================= Read UART =================
void readRadar() {

  while (RadarSerial.available()) {

    char c = (char)RadarSerial.read();
    lastByteMs = millis();

    if (c == '\n') {

      if (lineLen > 0) {
        lineBuf[lineLen] = '\0';

        // ตัด CR ที่ท้ายข้อความ
        if (lineLen > 0 && lineBuf[lineLen - 1] == '\r') {
          lineBuf[lineLen - 1] = '\0';
        }

        handleLine(lineBuf);
        lineLen = 0;
      }

    } else if (c >= 32 && c < 127) {

      if (lineLen < sizeof(lineBuf) - 1) {
        lineBuf[lineLen++] = c;
      } else {
        lineLen = 0;
      }
    }
  }
}

// ================= Distance =================
bool rangeFresh() {

  return distanceCm >= MIN_RANGE_CM &&
         lastRangeMs != 0 &&
         millis() - lastRangeMs < RANGE_TIMEOUT_MS;
}

bool inRange() {

  return rangeFresh() &&
         distanceCm <= MAX_RANGE_CM;
}

// ================= Detection =================
bool fullRange() {
  return zoneMinCm <= MIN_RANGE_CM && zoneMaxCm >= MAX_RANGE_CM;
}

// อยู่ในโซนหรือไม่ (มี hysteresis ที่ขอบ กันสถานะสลับรัว)
bool inZone() {
  static bool st = false;

  if (!rangeFresh()) {
    st = false;
    return false;
  }

  int lo = st ? zoneMinCm - ZONE_HYST_CM : zoneMinCm;
  int hi = st ? zoneMaxCm + ZONE_HYST_CM : zoneMaxCm;

  st = (distanceCm >= lo && distanceCm <= hi);
  return st;
}

void updateDetection(bool ot2) {

  bool zone = inZone();
  bool uartZone;

  if (!uartOn) {
    uartZone = false;
  } else if (!rangeFresh()) {
    uartZone = fullRange();   // ไม่มีข้อมูลระยะ -> ใช้ได้เฉพาะตอนไม่จำกัดโซน
  } else {
    uartZone = zone;
  }

  // OT2 ไม่มีข้อมูลระยะ จึงใช้ได้เฉพาะตอนโซนเป็นเต็มระยะ
  // (ไม่งั้นคนนอกโซนจะทำให้ติดได้ผ่านขา OT2)
  bool ot2Allowed = fullRange();

  bool present = false;

  if (DETECT_MODE == 0) {
    present = ot2;                              // โหมดนี้ไม่รองรับการกรองโซน
  } else if (DETECT_MODE == 1) {
    present = uartZone;
  } else {
    present = uartZone || (ot2 && ot2Allowed);
  }

  // เจอสัญญาณแต่อยู่นอกโซน
  outZoneFlag = uartOn && rangeFresh() && !zone;

  unsigned long now = millis();

  // ยืนยันการตรวจจับต่อเนื่อง
  if (present) {

    if (!candidateTiming) {
      candidateTiming = true;
      candidateSince = now;
    }

    if (now - candidateSince >= CONFIRM_MS) {
      lastSeenMs = now;
      hasSeen = true;
    }

  } else {

    candidateTiming = false;
  }

  // ค้างสถานะหลังสัญญาณหาย
  personDetected = hasSeen &&
                   (now - lastSeenMs < HOLD_MS);
}

// ================= Alarm =================
void updateAlarm() {

  if (SEPARATE_PINS) {

    digitalWrite(LED_PIN,
                 personDetected ? HIGH : LOW);

    if (personDetected) {

      bool buzzerState =
        BUZZER_BEEP ? ((millis() / 200) % 2 == 0) : true;

      digitalWrite(BUZZER_PIN,
                   buzzerState ? HIGH : LOW);

    } else {

      digitalWrite(BUZZER_PIN, LOW);
    }

  } else {

    digitalWrite(BUZZER_PIN,
                 personDetected ? HIGH : LOW);
  }
}

// ================= Self Test =================
void selfTest() {

  digitalWrite(LED_PIN, HIGH);
  digitalWrite(BUZZER_PIN, HIGH);

  delay(150);

  digitalWrite(BUZZER_PIN, LOW);

  delay(850);

  digitalWrite(LED_PIN, LOW);
}

// ================= Person Icon =================
void drawPerson(int cx, bool filled) {

  if (filled) {

    u8g2.drawDisc(cx, 10, 7);

    u8g2.drawDisc(
      cx, 36, 15,
      U8G2_DRAW_UPPER_LEFT |
      U8G2_DRAW_UPPER_RIGHT
    );

  } else {

    u8g2.drawCircle(cx, 10, 7);

    u8g2.drawCircle(
      cx, 36, 15,
      U8G2_DRAW_UPPER_LEFT |
      U8G2_DRAW_UPPER_RIGHT
    );

    u8g2.drawHLine(cx - 15, 36, 31);
  }
}

void drawAlertBrackets(int cx) {

  u8g2.drawCircle(
    cx, 22, 20,
    U8G2_DRAW_UPPER_LEFT |
    U8G2_DRAW_LOWER_LEFT
  );

  u8g2.drawCircle(
    cx, 22, 20,
    U8G2_DRAW_UPPER_RIGHT |
    U8G2_DRAW_LOWER_RIGHT
  );
}

// ================= Distance Display =================
bool distanceValid() {

  return rangeFresh() && inRange();
}

// ================= OLED Display =================
void updateDisplay() {

  u8g2.clearBuffer();

  const int iconCx = 20;

  if (personDetected) {

    bool blink = (millis() / 300) % 2 == 0;

    drawPerson(iconCx, blink);
    drawAlertBrackets(iconCx);

  } else {

    drawPerson(iconCx, false);

    u8g2.drawLine(4, 42, 36, 2);
    u8g2.drawLine(5, 42, 37, 2);
  }

  u8g2.setFont(u8g2_font_etl16thai_t);

  u8g2.setCursor(46, 20);
  u8g2.print(personDetected ? "พบคน!" : "ไม่พบคน");

  u8g2.setCursor(46, 40);
  u8g2.print("ระยะ");

  char num[12];

  if (distanceValid()) {
    snprintf(num, sizeof(num),
             "%.2f", distanceCm / 100.0);
  } else {
    snprintf(num, sizeof(num), "--");
  }

  u8g2.setFont(u8g2_font_helvB14_tr);
  u8g2.drawStr(0, 62, num);

  int w = u8g2.getStrWidth(num);

  u8g2.setFont(u8g2_font_etl16thai_t);
  u8g2.setCursor(w + 6, 62);
  u8g2.print("ม.");

  u8g2.sendBuffer();
}

// ================= BLE Telemetry =================
// รูปแบบข้อความสั้นๆ (CSV) เพื่อให้พอดีกับแพ็กเก็ต BLE:
//   "พบคน,ระยะเมตร,OT2,UART,ไกลเกิน"   เช่น  "1,1.23,1,0,0"
//   ถ้าไม่มีระยะที่ใช้ได้ ระยะจะเป็น -1
void sendTelemetry(bool ot2) {

  if (!deviceConnected) return;

  char buf[40];

  snprintf(buf, sizeof(buf), "%d,%.2f,%d,%d,%d",
           personDetected ? 1 : 0,
           distanceValid() ? distanceCm / 100.0 : -1.0,
           ot2 ? 1 : 0,
           uartOn ? 1 : 0,
           outZoneFlag ? 1 : 0);

  pCharTelemetry->setValue(buf);
  pCharTelemetry->notify();
}

// ================= Serial Monitor =================
void updateSerial(bool ot2) {

  if (personDetected != lastPersonState) {

    lastPersonState = personDetected;

    Serial.println(
      personDetected
      ? ">>> พบคน!"
      : ">>> ไม่พบคนแล้ว"
    );
  }

  static unsigned long lastPrint = 0;

  if (millis() - lastPrint >= SERIAL_INTERVAL_MS) {

    lastPrint = millis();

    Serial.print("สถานะ: ");
    Serial.print(personDetected ? "พบคน" : "ไม่พบคน");

    Serial.print(" | ระยะ: ");

    if (rangeFresh()) {

      Serial.print(distanceCm / 100.0, 2);
      Serial.print(" ม.");

      if (outZoneFlag) {
        Serial.print(" (นอกโซน)");
      }

    } else {

      Serial.print("--");
    }

    Serial.print(" | OT2=");
    Serial.print(ot2 ? 1 : 0);

    Serial.print(" | UART=");
    Serial.print(uartOn ? "ON" : "OFF");

    Serial.print(" | ZONE=");
    Serial.print(zoneMinCm);
    Serial.print("-");
    Serial.println(zoneMaxCm);
  }

  // แจ้งเตือนเมื่อไม่มีข้อมูล UART
  static bool warned = false;

  if (millis() - lastByteMs > 5000) {

    if (!warned) {

      warned = true;

      Serial.println(
        "! ไม่พบข้อมูล UART จากเรดาร์"
      );
    }

  } else {

    warned = false;
  }
}

// ================= Commands (USB) =================
//   SET,min,max  -> ตั้งโซน (ซม.)   เช่น  SET,30,300
//   GET          -> อ่านโซนปัจจุบัน
char cmdBuf[32];
uint8_t cmdLen = 0;

void handleCommand(const char* s) {
  int a, b;
  if (sscanf(s, "SET,%d,%d", &a, &b) == 2) {
    setZone(a, b);
    publishZoneBle();
  } else if (strncmp(s, "GET", 3) == 0) {
    printZone();
  }
}

void readCommands() {
  while (Serial.available()) {
    char ch = (char)Serial.read();
    if (ch == '\n' || ch == '\r') {
      if (cmdLen > 0) {
        cmdBuf[cmdLen] = '\0';
        handleCommand(cmdBuf);
        cmdLen = 0;
      }
    } else if (cmdLen < sizeof(cmdBuf) - 1) {
      cmdBuf[cmdLen++] = ch;
    }
  }
}

// ================= SETUP =================
void setup() {

  Serial.begin(115200);

  unsigned long t = millis();

  while (!Serial && millis() - t < 2000) {
    delay(10);
  }

  Serial.println();
  Serial.println("==============================");
  Serial.println(" S3KM1110 HUMAN RADAR SYSTEM");
  Serial.println(" ESP32-C3 + BLE + Zone");
  Serial.println("==============================");

  pinMode(RADAR_OT2, INPUT_PULLDOWN);

  pinMode(BUZZER_PIN, OUTPUT);
  pinMode(LED_PIN, OUTPUT);

  digitalWrite(BUZZER_PIN, LOW);
  digitalWrite(LED_PIN, LOW);

  // OLED
  u8g2.begin();
  u8g2.enableUTF8Print();

  // ทดสอบ LED และ Buzzer
  selfTest();

  // UART Radar
  RadarSerial.begin(
    RADAR_BAUD,
    SERIAL_8N1,
    RADAR_RX,
    RADAR_TX
  );

  lastByteMs = millis();

  // โหลดโซนที่บันทึกไว้
  loadZone();

  // BLE
  BLEDevice::init(BLE_NAME);
  pServer = BLEDevice::createServer();
  pServer->setCallbacks(new MyServerCallbacks());

  BLEService* pService = pServer->createService(SERVICE_UUID);

  pCharTelemetry = pService->createCharacteristic(
                     CHAR_TELEMETRY,
                     BLECharacteristic::PROPERTY_NOTIFY
                   );
  pCharTelemetry->addDescriptor(new BLE2902());

  pCharConfig = pService->createCharacteristic(
                  CHAR_CONFIG,
                  BLECharacteristic::PROPERTY_READ |
                  BLECharacteristic::PROPERTY_WRITE
                );
  pCharConfig->setCallbacks(new ConfigCallbacks());
  publishZoneBle();

  pService->start();

  BLEAdvertising* pAdvertising = BLEDevice::getAdvertising();
  pAdvertising->addServiceUUID(SERVICE_UUID);
  pServer->getAdvertising()->start();

  Serial.println("BLE Started. Waiting for connections...");
  Serial.println("System Ready!");
  Serial.println("Maximum range: 8 meters");
}

// ================= LOOP =================
void loop() {

  // อ่านข้อมูลเรดาร์
  readRadar();

  // รับคำสั่งตั้งโซนทาง USB และบันทึกค่า
  readCommands();
  saveZoneIfNeeded();

  // อ่านขา OT2
  bool ot2 = digitalRead(RADAR_OT2) == HIGH;
  lastOt2 = ot2;

  // ประมวลผลการตรวจจับ
  updateDetection(ot2);

  // ควบคุม LED และ Buzzer
  updateAlarm();

  // OLED
  static unsigned long lastDraw = 0;

  if (millis() - lastDraw >= DISPLAY_INTERVAL_MS) {

    lastDraw = millis();
    updateDisplay();
  }

  // ส่งข้อมูลขึ้นเว็บผ่าน BLE
  static unsigned long lastBle = 0;

  if (millis() - lastBle >= BLE_INTERVAL_MS) {

    lastBle = millis();
    sendTelemetry(lastOt2);
  }

  // Serial Monitor
  updateSerial(ot2);
}
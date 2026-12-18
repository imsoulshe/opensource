// ============================================================================
// Part 1 (Mega side): receive neck angle from the Nano, decide neckBad
// ----------------------------------------------------------------------------
// The MPU6050 is read on a separate Arduino Nano (../neck_nano/neck_nano.ino,
// written by 방성태). The Nano sends one line every 50 ms on its TX pin:
//     "A:12.3\n"  -> neck is 12.3 deg forward of the good-posture angle
//     "E\n"       -> Nano cannot talk to the MPU6050
// The Nano only measures; the Mega decides bad posture (mode limit + 3 s hold).
//
// Wiring: Nano TX(1) -> Mega RX1(19), Nano GND - Mega GND.
//
// Variables WRITTEN here: neckAngleDeg, neckBad
// Variables READ here   : useMode
// Constants used        : NECK_ANGLE_LIMIT_LAPTOP_DEG / NECK_ANGLE_LIMIT_BOOK_DEG,
//                         BAD_POSTURE_HOLD_MS, NECK_SERIAL_BAUD, NECK_DATA_TIMEOUT_MS
//
// If no valid data arrives for NECK_DATA_TIMEOUT_MS (Nano off, cable loose,
// or "E"), neckBad is forced to false so a broken sensor never blocks the
// focus timer. The status is printed once on Serial when it changes.
// ============================================================================

#include <stdlib.h>
#include "config.h"
#include "common.h"

#define NECK_SERIAL Serial1   // Mega hardware serial 1: RX1 = pin 19

static char          neckLineBuf[16];          // one incoming line, e.g. "A:-12.3"
static uint8_t       neckLineLen     = 0;
static unsigned long lastValidDataMs = 0;
static bool          neckOnline      = false;
static bool          neckBadTiming   = false;
static unsigned long neckBadStartMs  = 0;

#if WOKWI_SIM
// ----------------------------------------------------------------------------
// Simulator only (WOKWI_SIM = 1 in config.h): Wokwi cannot simulate two boards
// talking to each other, so the MPU6050 sits on the Mega's own I2C bus and this
// block does the Nano's job: same registers, same complementary filter, same
// BASE_ANGLE_DEG as ../neck_nano/neck_nano.ino. The rest of this file (limits,
// 3 s hold, offline check) runs exactly as on the real hardware.
// ----------------------------------------------------------------------------
#include <Wire.h>
#include <math.h>

static const uint8_t       SIM_MPU_ADDR       = 0x68;
static const float         SIM_BASE_ANGLE_DEG = 10.0;    // same as BASE_ANGLE_DEG on the Nano
static const float         SIM_ACCEL_SCALE    = 16384.0;
static const float         SIM_GYRO_SCALE     = 131.0;
static const unsigned long SIM_RETRY_MS       = 2000;

static bool          simMpuReady     = false;
static float         simFilteredDeg  = 0.0f;
static unsigned long simLastSampleMs = 0;
static unsigned long simLastRetryMs  = 0;
static unsigned long simLastMicros   = 0;
static int16_t       simAx, simAz, simGy;

static void simWriteReg(uint8_t reg, uint8_t value) {
  Wire.beginTransmission(SIM_MPU_ADDR);
  Wire.write(reg);
  Wire.write(value);
  Wire.endTransmission();
}

static int16_t simRead16() {
  uint8_t hi = Wire.read();
  uint8_t lo = Wire.read();
  return (int16_t)(((uint16_t)hi << 8) | lo);
}

static bool simReadMpu() {
  Wire.beginTransmission(SIM_MPU_ADDR);
  Wire.write(0x3B);                                   // ACCEL_XOUT_H
  if (Wire.endTransmission(false) != 0) return false;
  if (Wire.requestFrom(SIM_MPU_ADDR, (uint8_t)14) != 14) return false;
  simAx = simRead16();
  simRead16();                                        // accel Y (unused)
  simAz = simRead16();
  simRead16();                                        // temperature
  simRead16();                                        // gyro X
  simGy = simRead16();
  simRead16();                                        // gyro Z
  return true;
}

static float simAccelAngleDeg() {
  return atan2(simAz / SIM_ACCEL_SCALE, simAx / SIM_ACCEL_SCALE) * 180.0 / PI;
}

static bool simInitMpu() {
  simWriteReg(0x6B, 0x00);   // wake up
  simWriteReg(0x1A, 0x03);   // low-pass ~44 Hz
  simWriteReg(0x1B, 0x00);   // gyro +-250 deg/s
  simWriteReg(0x1C, 0x00);   // accel +-2 g
  if (!simReadMpu()) return false;
  simFilteredDeg = simAccelAngleDeg();
  simLastMicros  = micros();
  return true;
}

// Called every loop instead of readNeckSerial().
static void readNeckSim(unsigned long now) {
  if (!simMpuReady) {
    if (now - simLastRetryMs >= SIM_RETRY_MS) {
      simLastRetryMs = now;
      simMpuReady = simInitMpu();
    }
    return;
  }
  if (now - simLastSampleMs < (unsigned long)MPU_SAMPLE_INTERVAL_MS) return;
  simLastSampleMs = now;

  if (!simReadMpu()) { simMpuReady = false; simLastRetryMs = now; return; }

  unsigned long nowUs = micros();
  float dt = (nowUs - simLastMicros) / 1000000.0;
  simLastMicros = nowUs;
  float gyroRate = simGy / SIM_GYRO_SCALE;            // Wokwi gyro has no bias
  simFilteredDeg = COMPLEMENTARY_ALPHA * (simFilteredDeg + gyroRate * dt)
                 + (1.0 - COMPLEMENTARY_ALPHA) * simAccelAngleDeg();

  neckAngleDeg    = simFilteredDeg - SIM_BASE_ANGLE_DEG;
  lastValidDataMs = now;                              // same as a valid "A:" line
}
#endif  // WOKWI_SIM

// Parse one complete line. Returns true if it was a valid angle.
static bool parseNeckLine(const char *line) {
  if (line[0] == 'A' && line[1] == ':') {
    char *end;
    float angle = (float)strtod(line + 2, &end);
    if (end == line + 2) return false;   // "A:" with no number
    neckAngleDeg = angle;
    return true;
  }
  return false;                          // "E" or garbage => not valid
}

// Read all bytes that have arrived so far (never waits for more).
static void readNeckSerial(unsigned long now) {
  while (NECK_SERIAL.available() > 0) {
    char c = (char)NECK_SERIAL.read();

    if (c == '\r') continue;
    if (c == '\n') {
      neckLineBuf[neckLineLen] = '\0';
      if (parseNeckLine(neckLineBuf)) {
        lastValidDataMs = now;
      }
      neckLineLen = 0;
      continue;
    }
    if (neckLineLen < sizeof(neckLineBuf) - 1) {
      neckLineBuf[neckLineLen++] = c;
    } else {
      neckLineLen = 0;                   // line too long: drop it
    }
  }
}

void setupMpu() {
#if WOKWI_SIM
  Wire.setWireTimeout(3000, true);   // never hang if the simulated MPU is unwired
  simMpuReady    = simInitMpu();
  simLastRetryMs = millis();
  Serial.println(simMpuReady ? F("[NECK] WOKWI_SIM: MPU6050 on Mega I2C")
                             : F("[NECK] WOKWI_SIM: MPU6050 not found"));
#else
  NECK_SERIAL.begin(NECK_SERIAL_BAUD);
#endif
  neckAngleDeg    = 0.0f;
  neckBad         = false;
  neckOnline      = false;
  lastValidDataMs = millis();
}

void updateMpu() {
  unsigned long now = millis();
#if WOKWI_SIM
  readNeckSim(now);
#else
  readNeckSerial(now);
#endif

  // Online/offline check
  bool online = (now - lastValidDataMs < NECK_DATA_TIMEOUT_MS);
  if (online != neckOnline) {
    neckOnline = online;
    Serial.println(online ? F("[NECK] Nano data OK") : F("[NECK] no data from Nano"));
  }
  if (!online) {
    neckBad       = false;
    neckBadTiming = false;
    return;
  }

  // Limit depends on mode (looking down at a book is allowed more)
  float limitDeg = (useMode == MODE_BOOK) ? NECK_ANGLE_LIMIT_BOOK_DEG
                                          : NECK_ANGLE_LIMIT_LAPTOP_DEG;

  if (neckAngleDeg > limitDeg) {
    if (!neckBadTiming) {                // start timing when it first goes over
      neckBadTiming  = true;
      neckBadStartMs = now;
    }
    if (now - neckBadStartMs >= BAD_POSTURE_HOLD_MS) {
      neckBad = true;                    // over the limit for 3 s => bad
    }
  } else {
    neckBadTiming = false;               // back under the limit => good right away
    neckBad       = false;
  }
}

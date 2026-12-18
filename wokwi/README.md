# Running the Smart Seat in a simulator (Wokwi)

[Wokwi](https://wokwi.com) is a free online Arduino simulator. It has every part
we use: Mega 2560, Nano, HX711 load cells, MPU6050, HC-SR04 and the SSD1306 OLED.

**One limit:** Wokwi cannot run two Arduino boards wired to each other. So for the
simulator the MPU6050 is wired straight to the Mega (I2C pins 20/21, sharing the bus
with the OLED, address 0x68 vs 0x3C), and the Mega computes the neck angle itself
with the same math as `neck_nano.ino`. This is switched on by `WOKWI_SIM 1` in
`config.h`. The real build (`WOKWI_SIM 0`, the default) is unchanged.

```
wokwi/
  mega-single/ whole seat in ONE sketch.ino + diagram.json (paste this into wokwi.com)
  mega/        same code as separate files (for VS Code / arduino-cli)
  nano/        the Nano sketch alone with the MPU6050 (check the "A:12.3" lines)
  test-bench/  runs Mega + Nano TOGETHER on your PC (the part Wokwi can't do)
  sync.sh      refreshes mega/ and nano/ from smart_seat/ and neck_nano/
```

## 1. Run the seat on wokwi.com (no install, no account needed to run)

Use the **`mega-single/`** folder: the whole program is in one file there.

1. Open <https://wokwi.com/projects/new/arduino-mega>.
2. On GitHub open `wokwi/mega-single/sketch.ino`, press **Copy raw file**
   (the copy icon at the top right of the code). In Wokwi click the
   **sketch.ino** tab, select all (Ctrl+A) and paste (Ctrl+V).
3. Same for `wokwi/mega-single/diagram.json` into the **diagram.json** tab.
   All parts and wires appear on the right.
4. **Library Manager** tab, press **+**, search and add each of these:
   `HX711` (by Bogdan Necula), `Adafruit SSD1306`, `Adafruit GFX Library`.
5. Press the green **Play** button. Sign in and **Save** if you want a link to share.

(`mega/` holds the same code split into separate files, like `smart_seat/`.
You don't need it for wokwi.com. `wokwi.toml` is only for VS Code.)

If you change code in `smart_seat/`, run `bash wokwi/sync.sh` and paste again.

### How to "use" the seat in the simulator

Click a part while the simulation runs to get its sliders.

A person counts as **present** only when BOTH are true: weight on the seat
(load cells, total > 20 kg) AND a body in front of the ultrasonic sensor
(closer than 50 cm). The IR sensor in the backrest checks that the back touches it.

| To test | Do this | Expected |
|---|---|---|
| Bag on seat | Load cells about 13 kg and 12 kg, HC-SR04 `distance` left at 120 cm | Stays blue / "FREE SEAT", OLED says "Object on seat?" |
| Sit down | Load cells 35 kg and 33 kg, HC-SR04 `distance` 30 cm, slide switch LEFT (back on backrest) | Blue LED -> red LED, OLED "IN USE", focus counts up |
| Back off backrest | Slide switch RIGHT for 3 s | "Sit BACK! (paused)", focus stops |
| Lean | Left 45 kg, right 25 kg (difference > 5 kg) for 3 s | "Sit STRAIGHT!(paused)" |
| Bend neck | MPU6050: `accelZ` up to 1.0 (keep `accelX` 0.98) | neck ~35 deg; after 3 s "Fix NECK! (paused)" in laptop mode |
| Book mode | Green **MODE** button | Same 35 deg is now OK (book limit is 45) |
| Take a break | Yellow **AWAY** button, then walk off: distance 120, loads back to 13/12 (bag stays) | Yellow LED, "AWAY" screen with 30:00 countdown |
| Come back | Distance 30, loads 35/33 | Red LED again, timers kept |
| Leave, bag stays | Distance 120, loads 13/12, wait 10 s | Blue LED, "SEAT AVAILABLE" even with the bag on the seat |

If two warnings happen at once the OLED shows the most important: neck, then lean, then backrest.
`USE_ULTRASONIC_PRESENCE` and `USE_IR_BACKREST` in `config.h` turn either check off.

The Serial Monitor prints a status line every second
(`seat=0/1/2` = available/occupied/away, `posture=0..4` = good/neck/lean/unknown/backrest,
`weight`, `near` (ultrasonic) and `back` (IR) show the three sensor checks).

Neck angle in the simulator: the sensor's X axis points up the neck, so
angle = atan2(accelZ, accelX). `accelX 0.98, accelZ 0.17` is about 10 deg, which is
`BASE_ANGLE_DEG`, so the start position reads ~0 deg (good posture).

| accelZ (accelX = 0.98) | neck reading |
|---|---|
| 0.17 | ~0 deg (good) |
| 0.70 | ~26 deg (OK in both modes) |
| 1.00 | ~36 deg (bad in laptop mode, OK in book mode) |
| 1.50 | ~47 deg (bad in both modes) |

In the simulator the load cells use calibration factor 0.42 (Wokwi's 50 kg cell
gives 21000 counts at 50 kg). The real factors are still a TODO.

## 2. The Nano alone

New project at <https://wokwi.com/projects/new/arduino-nano>, paste `nano/sketch.ino`
and `nano/diagram.json`, press Play. The Serial Monitor shows the exact lines the
Nano sends to the Mega (`A:-0.2` ...). Move the MPU6050 `accelZ` slider to see the angle change.

## 3. Mega + Nano together (test bench)

`test-bench/run.js` runs both compiled firmwares at once in
[avr8js](https://github.com/wokwi/avr8js) (Wokwi's open-source AVR core), wires
Nano TX to Mega RX1, emulates both HX711s, the MPU6050 and the OLED, plays a
scripted scenario (sit, bend neck, book mode, lean, away, come back, leave) and
prints the Serial output, LED changes and ASCII snapshots of the OLED.

1. Build the hex files. In Arduino IDE: **Sketch > Export Compiled Binary** for
   `smart_seat` (board Mega 2560) and `neck_nano` (board Nano). Or with arduino-cli:
   `arduino-cli compile -b arduino:avr:mega smart_seat --output-dir build/mega`.
2. `cd wokwi/test-bench && npm install`
3. Both boards, real build:
   `node run.js dual ../../build/mega/smart_seat.ino.hex ../../build/nano/neck_nano.ino.hex`
4. Mega alone with `WOKWI_SIM=1`: `node run.js sim <that hex>`

## Using Wokwi in VS Code instead

Each folder has a `wokwi.toml`. Install the "Wokwi Simulator" extension, compile
the folder's `sketch.ino` with output in `build/` (e.g.
`arduino-cli compile -b arduino:avr:mega wokwi/mega --output-dir wokwi/mega/build`),
then run **Wokwi: Start Simulator**.

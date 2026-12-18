#!/bin/bash
# Copies the real sketches into the Wokwi folders so they can be pasted into
# wokwi.com. Run it again after changing anything in smart_seat/ or neck_nano/.
#   bash wokwi/sync.sh
set -e
cd "$(dirname "$0")"
# Mega: main sketch becomes sketch.ino (Wokwi's required name), WOKWI_SIM on.
cp ../smart_seat/smart_seat.ino mega/sketch.ino
for f in config.h common.h fayoz_parts.ino loadcell.ino neck_receiver.ino oled_timer.ino; do
  cp "../smart_seat/$f" "mega/$f"
done
sed -i.bak 's/^#define WOKWI_SIM 0$/#define WOKWI_SIM 1/' mega/config.h && rm -f mega/config.h.bak
grep -q '^#define WOKWI_SIM 1$' mega/config.h || { echo "WOKWI_SIM line not found in config.h"; exit 1; }
# Nano: unchanged sketch (Wokwi runs it alone; watch "A:..." in its Serial Monitor).
cp ../neck_nano/neck_nano.ino nano/sketch.ino
echo "Wokwi files updated."

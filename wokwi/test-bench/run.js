// Headless test bench: runs the compiled smart seat firmware in avr8js
// (the open-source AVR core behind Wokwi) with emulated HX711 x2, MPU6050,
// SSD1306, buttons and LEDs.
//   node run.js sim  <mega_sim.hex>                 -> Mega alone, MPU on Mega I2C (WOKWI_SIM=1)
//   node run.js dual <mega_real.hex> <nano.hex>     -> real build: Nano TX -> Mega RX1
const fs = require('fs');
const A = require('avr8js');

function loadHex(path, size) {
  const prog = new Uint8Array(size);
  let base = 0;
  for (const line of fs.readFileSync(path, 'utf8').split(/\r?\n/)) {
    if (!line.startsWith(':')) continue;
    const n = parseInt(line.substr(1, 2), 16), addr = parseInt(line.substr(3, 4), 16), type = parseInt(line.substr(7, 2), 16);
    if (type === 0) for (let i = 0; i < n; i++) prog[base + addr + i] = parseInt(line.substr(9 + i * 2, 2), 16);
    else if (type === 2) base = parseInt(line.substr(9, 4), 16) << 4;
    else if (type === 4) base = parseInt(line.substr(9, 4), 16) << 16;
  }
  return new Uint16Array(prog.buffer);
}

// ---------------- I2C devices ----------------
class Mpu6050 {
  constructor() { this.addr = 0x68; this.reg = 0; this.first = true; this.regs = new Uint8Array(128); this.regs[0x75] = 0x68; this.set(0.98, 0, 0.17); }
  set(ax, ay, az, gy = 0) {
    const w = (r, v) => { v = Math.max(-32768, Math.min(32767, Math.round(v))) & 0xffff; this.regs[r] = v >> 8; this.regs[r + 1] = v & 0xff; };
    w(0x3b, ax * 16384); w(0x3d, ay * 16384); w(0x3f, az * 16384); w(0x41, 0); w(0x43, 0); w(0x45, gy * 131); w(0x47, 0);
  }
  begin() { this.first = true; }
  write(b) { if (this.first) { this.reg = b; this.first = false; } else { this.regs[this.reg & 0x7f] = b; this.reg++; } }
  read() { return this.regs[(this.reg++) & 0x7f]; }
}
class Ssd1306 {
  constructor() { this.addr = 0x3c; this.buf = new Uint8Array(1024); this.c0 = 0; this.c1 = 127; this.p0 = 0; this.p1 = 7; this.col = 0; this.page = 0; this.argq = []; this.need = 0; this.ctrl = null; }
  begin() { this.ctrl = null; }
  write(b) {
    if (this.ctrl === null) { this.ctrl = b; return; }
    if (this.ctrl & 0x40) { // data
      this.buf[this.page * 128 + this.col] = b;
      if (++this.col > this.c1) { this.col = this.c0; if (++this.page > this.p1) this.page = this.p0; }
      return;
    }
    if (this.need) { this.argq.push(b); if (--this.need === 0) this.cmd(); return; }
    const args = { 0x81: 1, 0x8d: 1, 0x20: 1, 0x21: 2, 0x22: 2, 0xa8: 1, 0xd3: 1, 0xd5: 1, 0xd9: 1, 0xda: 1, 0xdb: 1 };
    this.argq = [b]; this.need = args[b] || 0; if (!this.need) this.cmd();
  }
  cmd() { const [c, a, b] = this.argq; if (c === 0x21) { this.c0 = a; this.c1 = b; this.col = a; } if (c === 0x22) { this.p0 = a; this.p1 = b; this.page = a; } }
  read() { return 0xff; }
  ascii() { // 2x2 pixel blocks -> 64 x 32 chars
    const px = (x, y) => (this.buf[(y >> 3) * 128 + x] >> (y & 7)) & 1;
    const out = [];
    for (let y = 0; y < 64; y += 2) { let s = ''; for (let x = 0; x < 128; x += 2) { const n = px(x, y) + px(x + 1, y) + px(x, y + 1) + px(x + 1, y + 1); s += n >= 2 ? '#' : n ? '+' : ' '; } out.push('|' + s + '|'); }
    return out.join('\n');
  }
}
class Bus {
  constructor(twi, devs) { this.twi = twi; this.devs = devs; this.cur = null; }
  start() { this.twi.completeStart(); }
  stop() { this.cur = null; this.twi.completeStop(); }
  connectToSlave(addr, write) { this.cur = this.devs.find(d => d.addr === addr) || null; if (this.cur) this.cur.begin(); this.twi.completeConnect(!!this.cur); }
  writeByte(v) { if (this.cur) this.cur.write(v); this.twi.completeWrite(!!this.cur); }
  readByte(ack) { this.twi.completeRead(this.cur ? this.cur.read() : 0xff); }
}

// ---------------- HX711 ----------------
class Hx711 {
  constructor(cpu, port, dtBit, sckBit) {
    Object.assign(this, { cpu, port, dtBit, sckBit }); this.grams = 0; this.bit = 0; this.readyAt = 0; this.word = 0; this.reading = false; this.lastSck = 0;
    port.setPin(dtBit, false); // ready
    port.addListener((v) => {
      const sck = (v >> sckBit) & 1;
      if (sck && !this.lastSck) this.rise();
      this.lastSck = sck;
    });
  }
  rise() {
    if (!this.reading) { if (this.cpu.cycles < this.readyAt) return; this.reading = true; this.bit = 0; this.word = Math.round(this.grams * 0.42) & 0xffffff; }
    if (this.bit < 24) { this.port.setPin(this.dtBit, !!((this.word >> (23 - this.bit)) & 1)); this.bit++; }
    else { this.reading = false; this.port.setPin(this.dtBit, true); this.readyAt = this.cpu.cycles + 16e6 / 10; this.waitReady = true; }
  }
  poll() { if (this.waitReady && this.cpu.cycles >= this.readyAt) { this.waitReady = false; this.port.setPin(this.dtBit, false); } }
}

// ---------------- MCU builders ----------------
function mega(hexPath, withMpu) {
  const cpu = new A.CPU(loadHex(hexPath, 256 * 1024), 8192 + 256);
  const t0 = new A.AVRTimer(cpu, { ...A.timer0Config, compAInterrupt: 0x2a, compBInterrupt: 0x2c, ovfInterrupt: 0x2e, compPortA: A.portBConfig.PORT, compPinA: 7, compPortB: A.portGConfig.PORT, compPinB: 5 });
  const u0 = new A.AVRUSART(cpu, { ...A.usart0Config, rxCompleteInterrupt: 0x32, dataRegisterEmptyInterrupt: 0x34, txCompleteInterrupt: 0x36 }, 16e6);
  const u1 = new A.AVRUSART(cpu, { rxCompleteInterrupt: 0x48, dataRegisterEmptyInterrupt: 0x4a, txCompleteInterrupt: 0x4c, UCSRA: 0xc8, UCSRB: 0xc9, UCSRC: 0xca, UBRRL: 0xcc, UBRRH: 0xcd, UDR: 0xce }, 16e6);
  const twi = new A.AVRTWI(cpu, { ...A.twiConfig, twiInterrupt: 0x4e }, 16e6);
  const ports = {}; for (const p of 'ABCDEFGHJKL') ports[p] = new A.AVRIOPort(cpu, A['port' + p + 'Config']);
  const oled = new Ssd1306(), mpu = new Mpu6050();
  twi.eventHandler = new Bus(twi, withMpu ? [oled, mpu] : [oled]);
  const L = new Hx711(cpu, ports.C, 7, 6), R = new Hx711(cpu, ports.C, 5, 4);
  ports.A.setPin(2, true); // IR OUT high = no obstacle (back not on backrest)
  // HC-SR04: TRIG = PA0 (pin 22), ECHO = PA1 (pin 23). distanceCm = Infinity -> no echo.
  const sonar = { distanceCm: 120 }; let lastTrig = 0;
  ports.A.setPin(1, false);
  ports.A.addListener((v) => {
    const trig = v & 1;
    if (lastTrig && !trig && isFinite(sonar.distanceCm)) {
      const us = sonar.distanceCm * 58.3;
      cpu.addClockEvent(() => { ports.A.setPin(1, true); cpu.addClockEvent(() => ports.A.setPin(1, false), Math.round(us * 16)); }, 16 * 400);
    }
    lastTrig = trig;
  });
  return { cpu, u0, u1, ports, oled, mpu, L, R, t0, twi, sonar };
}
function nano(hexPath) {
  const cpu = new A.CPU(loadHex(hexPath, 32 * 1024));
  const t0 = new A.AVRTimer(cpu, A.timer0Config);
  const u0 = new A.AVRUSART(cpu, A.usart0Config, 16e6);
  const twi = new A.AVRTWI(cpu, A.twiConfig, 16e6);
  const portB = new A.AVRIOPort(cpu, A.portBConfig), portC = new A.AVRIOPort(cpu, A.portCConfig), portD = new A.AVRIOPort(cpu, A.portDConfig);
  const mpu = new Mpu6050(); twi.eventHandler = new Bus(twi, [mpu]);
  return { cpu, u0, twi, mpu, portB };
}

// ---------------- Run ----------------
const [mode, megaHex, nanoHex] = process.argv.slice(2);
const M = mega(megaHex, mode === 'sim');
const N = mode === 'dual' ? nano(nanoHex) : null;
const neck = mode === 'sim' ? M.mpu : N.mpu;
let line = '', nanoLine = '', nanoLines = 0, lastNanoLine = '';
M.u0.onByteTransmit = (b) => { if (b === 10) { console.log(`  [${(M.cpu.cycles / 16e6).toFixed(1)}s] ${line.trim()}`); line = ''; } else line += String.fromCharCode(b); };
let maxq = 0; const rxq = []; if (N) N.u0.onByteTransmit = (b) => { rxq.push(b); if (b === 10) { nanoLines++; lastNanoLine = nanoLine.trim(); nanoLine = ''; } else nanoLine += String.fromCharCode(b); };

const deg = (d) => [Math.cos(d * Math.PI / 180), 0, Math.sin(d * Math.PI / 180)]; // absolute neck angle -> accel
let ledState = '';
function leds() { const a = M.ports.A; const s = `red=${+a.pinState(3) === A.PinState.High ? 1 : 0} yellow=${a.pinState(4) === A.PinState.High ? 1 : 0} blue=${a.pinState(5) === A.PinState.High ? 1 : 0}`; return s; }
const btn = (bit, down) => M.ports.A.setPin(bit, !down);
M.ports.A.setPin(6, true); M.ports.A.setPin(7, true);

const sit = (l, r) => { M.L.grams = l; M.R.grams = r; };
const back = (on) => M.ports.A.setPin(2, !on);   // IR LOW = back on backrest
const steps = [
  [3.5, 'heavy bag on the seat: 25 kg, nobody in front of the ultrasonic (120 cm)', () => sit(13000, 12000)],
  [7, 'OLED snapshot (should stay FREE, "Object on seat?")', 'oled'],
  [7.5, 'bag removed; person sits: 35+33 kg, chest 30 cm from sensor, back on backrest', () => { sit(35000, 33000); M.sonar.distanceCm = 30; back(true); }],
  [10.5, 'head bends to 45 deg absolute (35 past good posture, laptop limit 30)', () => neck.set(...deg(45))],
  [15, 'press MODE -> book mode (limit 45)', () => btn(6, true)], [15.2, null, () => btn(6, false)],
  [16.5, 'head back to good posture', () => neck.set(...deg(10))],
  [17.5, 'leans forward off the backrest', () => back(false)],
  [21.5, 'OLED snapshot (expect "Sit BACK!")', 'oled'],
  [22, 'back on backrest', () => back(true)],
  [23.5, 'lean: L=45 kg, R=25 kg', () => sit(45000, 25000)],
  [27.5, 'sit straight again', () => sit(35000, 33000)],
  [29.5, 'press AWAY', () => btn(7, true)], [29.7, null, () => btn(7, false)],
  [30.5, 'gets up, leaves the bag (25 kg) on the seat, walks away', () => { sit(13000, 12000); M.sonar.distanceCm = Infinity; back(false); }],
  [33.5, 'comes back and sits', () => { sit(35000, 33000); M.sonar.distanceCm = 30; back(true); }],
  [36.5, 'leaves for good, bag stays on the seat', () => { sit(13000, 12000); M.sonar.distanceCm = Infinity; back(false); }],
  [47, 'OLED snapshot (expect FREE again even though the bag is there)', 'oled'],
];
const END = 48;
const runTo = (cpu, cyc, extra) => { while (cpu.cycles < cyc) { A.avrInstruction(cpu); cpu.tick(); } };
let si = 0; const t1 = Date.now();
for (let t = 0; t < END; t += 0.0001) {
  const cyc = Math.round(t * 16e6);
  if (N) runTo(N.cpu, cyc);
  runTo(M.cpu, cyc); M.L.poll(); M.R.poll();
  if (N && rxq.length && !(M.cpu.data[0xc8] & 0x80) && M.u1.writeByte(rxq[0])) rxq.shift(); if (rxq.length > maxq) maxq = rxq.length;
  while (si < steps.length && steps[si][0] <= t) {
    const [ts, label, act] = steps[si++];
    if (label) console.log(`\n>>> t=${ts}s ${label}`);
    if (act === 'oled') console.log(M.oled.ascii()); else act();
  }
  const l = leds(); if (l !== ledState) { ledState = l; console.log(`  LED ${l}`); }
}
if (N) console.log(`\nNano sent ${nanoLines} lines, last: "${lastNanoLine}", max queued bytes ${maxq}`);
console.log(`(simulated ${END}s in ${((Date.now() - t1) / 1000).toFixed(1)}s)`);

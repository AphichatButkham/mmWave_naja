// ===== Human Radar Dashboard (S3KM1110 + ESP32-C3) =====
// รับข้อมูลผ่าน Web Serial (USB) จากบรรทัดที่บอร์ดพิมพ์ เช่น
// "สถานะ: พบคน | ระยะ: 1.23 ม. | OT2=1 | UART=ON"  — ไม่ต้องแก้โค้ดบอร์ด
const MAX_M = 8, MAX_POINTS = 60;
const $ = id => document.getElementById(id);
const S = { mode: 'idle', present: false, dist: null, ot2: null, uart: null,
            count: 0, presentMs: 0, minDist: null, start: 0, lastTick: 0 };
let port, reader, closed, writer, writableClosed, bleCfg, demoTimer, chart;
// โซนตรวจจับ (หน่วยเซนติเมตร): min/max = ค่าที่กำลังแก้ไข, applied = ค่าที่บอร์ดใช้อยู่
const Z = { min: 1, max: 800, applied: { min: 1, max: 800 } }, GAP = 10;
const cv = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const fmt = n => String(n).padStart(2, '0');
const clock = () => new Date().toLocaleTimeString('th-TH');
const dur = s => `${fmt(Math.floor(s / 3600))}:${fmt(Math.floor(s % 3600 / 60))}:${fmt(s % 60)}`;

// ---------- Radar SVG ----------
const CX = 160, CY = 175, R = 150, PX = R / MAX_M;   // PX = พิกเซลต่อ 1 เมตร
function buildRadar() {
  let h = '';
  h += `<path class="r-fill" d="M${CX - R} ${CY}A${R} ${R} 0 0 1 ${CX + R} ${CY}Z"/>`;
  h += `<path id="rZone" class="r-zone"/><path id="rZoneP" class="r-zone-p"/>`;
  for (let m = 2; m <= MAX_M; m += 2) {
    const r = PX * m;
    h += `<path class="r-ring" d="M${CX - r} ${CY}A${r} ${r} 0 0 1 ${CX + r} ${CY}"/>`;
    h += `<text class="r-label" x="${CX - 4}" y="${CY - r + 10}" text-anchor="end">${m} ม.</text>`;
  }
  for (let m = -6; m <= 6; m += 2) {
    if (!m) continue;
    const x = CX + PX * m, dy = Math.sqrt(R * R - (PX * m) ** 2);
    h += `<line class="r-grid" x1="${x}" y1="${CY}" x2="${x}" y2="${CY - dy}"/>`;
  }
  h += `<line class="r-axis" x1="${CX}" y1="${CY}" x2="${CX}" y2="${CY - R - 4}"/>`;
  h += `<line class="r-axis solid" x1="${CX - R - 4}" y1="${CY}" x2="${CX + R + 4}" y2="${CY}"/>`;
  for (let m = -8; m <= 8; m += 2) {
    const x = CX + PX * m;
    h += `<line class="r-tick" x1="${x}" y1="${CY}" x2="${x}" y2="${CY + 4}"/>`;
    h += `<text class="r-label" x="${x}" y="${CY + 14}" text-anchor="middle">${m > 0 ? '+' + m : m}</text>`;
  }
  h += `<text class="r-title" x="${CX + 5}" y="9">Y ลึก ↑</text>`;
  h += `<text class="r-title" x="${CX - R}" y="${CY + 27}">◀ X ซ้าย (−)</text>`;
  h += `<text class="r-title" x="${CX + R}" y="${CY + 27}" text-anchor="end">X ขวา (+) ▶</text>`;
  h += `<defs><marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" style="fill:var(--orange)"/></marker></defs>`;
  h += `<polyline class="r-trail" id="rTrail" points=""/>`;
  h += `<line class="r-disp" id="rDisp" x1="0" y1="0" x2="0" y2="0" marker-end="url(#arrow)"/>`;
  h += `<circle class="r-start" id="rStart" cx="0" cy="0" r="5"/><text class="r-title" id="rStartTxt" x="0" y="0">เริ่ม</text>`;
  h += `<line class="r-line" id="rLine" x1="${CX}" y1="${CY}" x2="${CX}" y2="${CY}"/>`;
  h += `<circle class="r-ping" id="rPing" cx="${CX}" cy="${CY}" r="6"/><circle class="r-dot" id="rDot" cx="${CX}" cy="${CY}" r="8"/>`;
  h += `<circle cx="${CX}" cy="${CY}" r="5" style="fill:var(--green-800)"/>`;
  $('radarSvg').innerHTML = h;
}

// ---------- Chart ----------
const zonePlugin = { id: 'zoneBand', beforeDatasetsDraw(c) {
  const a = c.chartArea, y = c.scales.y; if (!a || !y) return;
  const y1 = y.getPixelForValue(Z.applied.max / 100), y2 = y.getPixelForValue(Z.applied.min / 100), x = c.ctx;
  x.save(); x.fillStyle = `rgba(${cv('--acc-rgb')},.09)`; x.fillRect(a.left, y1, a.right - a.left, y2 - y1);
  x.strokeStyle = `rgba(${cv('--acc-rgb')},.45)`; x.setLineDash([4, 4]);
  [y1, y2].forEach(v => { x.beginPath(); x.moveTo(a.left, v); x.lineTo(a.right, v); x.stroke(); }); x.restore();
} };
function buildChart() {
  chart = new Chart($('trendChart'), {
    type: 'line', plugins: [zonePlugin],
    data: { labels: [], datasets: [{ label: 'ระยะ (ม.)', data: [], borderColor: cv('--green'), borderWidth: 2.5, tension: .35,
      pointRadius: 0, fill: true, spanGaps: false,
      backgroundColor: c => { const a = c.chart.chartArea; if (!a) return `rgba(${cv('--acc-rgb')},.1)`;
        const g = c.chart.ctx.createLinearGradient(0, a.top, 0, a.bottom); g.addColorStop(0, `rgba(${cv('--acc-rgb')},.25)`); g.addColorStop(1, `rgba(${cv('--acc-rgb')},0)`); return g; } }] },
    options: { responsive: true, maintainAspectRatio: false, animation: false,
      plugins: { legend: { display: false } },
      scales: { y: { min: 0, max: MAX_M, ticks: { font: { family: 'JetBrains Mono', size: 10 }, color: '#a0b0a9', stepSize: 2 }, grid: { color: '#eaf3ee' } },
                x: { ticks: { display: false }, grid: { display: false } } } }
  });
}
function pushPoint() {
  const d = chart.data;
  d.labels.push(clock()); d.datasets[0].data.push(S.present && S.dist != null ? S.dist : null);
  if (d.labels.length > MAX_POINTS) { d.labels.shift(); d.datasets[0].data.shift(); }
  chart.update(); $('chartEmpty').classList.add('hidden');
}

// ---------- Update UI ----------
function apply(p) {
  const was = S.present; S.lastData = Date.now();
  Object.assign(S, p);
  if (S.present && !was) { S.count++; addLog(true); if (S.sound) beep(); }
  if (!S.present && was) addLog(false);
  if (S.present && S.dist != null && (S.minDist == null || S.dist < S.minDist)) S.minDist = S.dist;

  const alert = S.present;
  $('hero').classList.toggle('alert', alert);
  $('heroTitle').textContent = alert ? 'พบคนในพื้นที่!' : 'ไม่พบคนในพื้นที่';
  $('heroSub').textContent = alert ? (S.dist != null ? `อยู่ห่างจากเซนเซอร์ประมาณ ${S.dist.toFixed(2)} เมตร` : 'ตรวจพบการเคลื่อนไหว')
                                   : S.far ? 'พบสัญญาณนอกโซนที่กำหนด — ยังไม่นับว่าพบคน' : 'เรดาร์กำลังเฝ้าระวัง ระยะสูงสุด 8 เมตร';
  const rc = $('radarCard');
  rc.classList.toggle('alert', alert); rc.classList.toggle('idle', !alert);
  const b = $('presenceBadge'); b.textContent = alert ? 'พบคน' : 'ว่าง'; b.className = 'gauge-status ' + (alert ? 'alert' : '');
  $('distValue').textContent = S.dist != null ? S.dist.toFixed(2) : '--';
  // ---- การกระจัด / เส้นทาง ----
  const now = Date.now();
  if (S.present && S.dist != null) {
    const pos = { x: S.x || 0, y: S.dist, t: now };
    if (!S.org) { S.org = pos; S.path = 0; S.trail = [pos]; S.vx = S.vy = 0; }
    else {
      const last = S.trail[S.trail.length - 1], seg = Math.hypot(pos.x - last.x, pos.y - last.y);
      if (seg > 0.03) S.path += seg;                       // กรองสัญญาณสั่น < 3 ซม.
      S.trail.push(pos); if (S.trail.length > 40) S.trail.shift();
      const ref = S.trail.find(q => now - q.t <= 2000), dt = (now - ref.t) / 1000;
      if (dt > 0.3) { S.vx = (pos.x - ref.x) / dt; S.vy = (pos.y - ref.y) / dt; }
    }
  } else { S.org = null; S.trail = []; S.vx = S.vy = 0; }
  let px = CX, py = CY;
  if (S.dist != null) {
    let X = S.x || 0, Y = Math.min(S.dist, MAX_M);
    const len = Math.hypot(X, Y); if (len > MAX_M) { X *= MAX_M / len; Y *= MAX_M / len; }
    px = CX + X * PX; py = CY - Y * PX;
  }
  ['rDot', 'rPing'].forEach(i => { $(i).setAttribute('cx', px); $(i).setAttribute('cy', py); });
  $('rLine').setAttribute('x2', px); $('rLine').setAttribute('y2', py);
  $('xVal').textContent = S.dist != null ? (S.x || 0).toFixed(2) : '--';
  $('zVal').textContent = S.dist != null && S.z != null ? S.z.toFixed(2) : '--';
  const P = q => `${CX + q.x * PX},${CY - q.y * PX}`;
  const tr = S.trail || [];
  $('rTrail').setAttribute('points', tr.map(P).join(' '));
  const showD = S.org && tr.length > 1;
  ['rDisp', 'rStart', 'rStartTxt'].forEach(i => $(i).style.opacity = showD ? 1 : 0);
  if (S.org) {
    const sx = CX + S.org.x * PX, sy = CY - S.org.y * PX;
    $('rStart').setAttribute('cx', sx); $('rStart').setAttribute('cy', sy);
    $('rStartTxt').setAttribute('x', sx + 7); $('rStartTxt').setAttribute('y', sy + 3);
    $('rDisp').setAttribute('x1', sx); $('rDisp').setAttribute('y1', sy);
    $('rDisp').setAttribute('x2', px); $('rDisp').setAttribute('y2', py);
    const dx = (S.x || 0) - S.org.x, dy = S.dist - S.org.y, sg = v => (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(2);
    $('dispVal').textContent = Math.hypot(dx, dy).toFixed(2) + ' ม.';
    $('dispXY').textContent = `ΔX ${sg(dx)} · ΔY ${sg(dy)}`;
    $('pathVal').textContent = S.path.toFixed(2) + ' ม.';
    $('spdVal').textContent = Math.hypot(S.vx, S.vy).toFixed(2) + ' ม./วิ';
    const t = [];
    if (S.vy > 0.15) t.push('ออกห่าง'); else if (S.vy < -0.15) t.push('เข้าใกล้');
    if (S.vx > 0.15) t.push('ไปขวา'); else if (S.vx < -0.15) t.push('ไปซ้าย');
    $('dirVal').textContent = t.length ? t.join(' + ') : 'นิ่ง';
  } else { ['dispVal', 'pathVal', 'spdVal', 'dirVal'].forEach(i => $(i).textContent = '--'); $('dispXY').textContent = 'ΔX -- · ΔY --'; }
  setChip('chipOt2', 'ot2Val', S.ot2 == null ? null : S.ot2 === 1, v => v ? 'HIGH' : 'LOW');
  setChip('chipUart', 'uartVal', S.uart, v => v ? 'ON' : 'OFF');
  $('stCount').textContent = S.count;
  $('stMin').textContent = S.minDist != null ? S.minDist.toFixed(2) : '--';
  pushPoint();
}
function setChip(chip, val, on, label) {
  $(chip).classList.toggle('on', !!on); $(val).textContent = on == null ? '--' : label(on);
}
function logEvent(cls, icon, text) {
  const ul = $('logList'); ul.querySelector('.log-empty')?.remove();
  const li = document.createElement('li'); li.className = cls;
  li.innerHTML = `<i class="fa-solid ${icon}"></i><span>${text}</span><time>${clock()}</time>`;
  ul.prepend(li); while (ul.children.length > 20) ul.lastChild.remove();
}
function addLog(inn) {
  logEvent(inn ? 'in' : 'out', inn ? 'fa-person-walking' : 'fa-circle-check',
           inn ? 'พบคน' + (S.dist != null ? ` ที่ ${S.dist.toFixed(2)} ม.` : '') : 'ไม่พบคนแล้ว');
}
function resetStats() {
  Object.assign(S, { count: 0, presentMs: 0, minDist: null, start: Date.now(), org: null, trail: [], path: 0 });
  $('logList').innerHTML = '<li class="log-empty">ยังไม่มีเหตุการณ์</li>';
  $('stCount').textContent = 0; $('stMin').textContent = '--'; $('stPresent').textContent = '00:00';
}
function setMode(m) {
  S.mode = m; const on = m !== 'idle';
  $('connBadge').classList.toggle('on', on);
  $('connText').textContent = m === 'usb' || m === 'ble' ? 'เชื่อมต่อแล้ว' : m === 'demo' ? 'โหมดทดลอง' : 'ยังไม่เชื่อมต่อ';
  const li = $('liveIndicator'); li.className = 'live-indicator' + (m === 'idle' ? ' paused' : m === 'demo' ? ' demo' : '');
  $('liveText').textContent = m === 'idle' ? 'PAUSED' : m === 'demo' ? 'DEMO DATA' : 'LIVE DATA';
  const cb = $('chartBadge'); cb.className = 'chart-badge' + (m === 'idle' ? ' idle' : m === 'demo' ? ' demo' : '');
  cb.innerHTML = `<i class="fa-solid fa-signal"></i> ${m === 'idle' ? 'Idle' : m === 'demo' ? 'Demo' : 'Live'}`;
  $('btnDemo').classList.toggle('active', m === 'demo');
  $('btnConnect').innerHTML = on && m !== 'demo'
    ? '<i class="fa-solid fa-link-slash"></i> ตัดการเชื่อมต่อ'
    : '<i class="fa-solid fa-plug"></i> เชื่อมต่ออุปกรณ์ <i class="fa-solid fa-chevron-down caret"></i>';
  if (on) { S.start = Date.now(); S.lastTick = Date.now(); S.lastData = Date.now(); }
  if (!on) apply({ present: false, dist: null, ot2: null, uart: null, far: false });
}
function toast(msg, err) {
  const t = $('toast'); t.className = 'toast show' + (err ? ' err' : ''); t.querySelector('span').textContent = msg;
  t.querySelector('i').className = 'fa-solid ' + (err ? 'fa-circle-exclamation' : 'fa-circle-check');
  clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove('show'), 3200);
}

// ---------- Web Serial ----------
function parseLine(l) {
  const c = l.match(/CFG,(\d+),(\d+)/); if (c) return syncZone(+c[1], +c[2]);
  const m = l.match(/สถานะ:\s*(ไม่พบคน|พบคน).*?ระยะ:\s*(?:([\d.]+)\s*ม|--).*?OT2=(\d).*?UART=(ON|OFF)/);
  if (!m) return;
  const z = l.match(/ZONE=(\d+)-(\d+)/); if (z) syncZone(+z[1], +z[2]);
  apply({ present: m[1] === 'พบคน', dist: m[2] ? parseFloat(m[2]) : null, ot2: +m[3], uart: m[4] === 'ON', far: /นอกโซน|ไกลเกิน/.test(l) });
}
async function connectUsb() {
  if (!('serial' in navigator)) return toast('เบราว์เซอร์นี้ไม่รองรับ Web Serial — ใช้ Chrome หรือ Edge', true);
  try {
    stopDemo();
    port = await navigator.serial.requestPort();
    await port.open({ baudRate: 115200 });
    const enc = new TextEncoderStream(); writableClosed = enc.readable.pipeTo(port.writable); writer = enc.writable.getWriter();
    setMode('usb'); toast('เชื่อมต่อเรดาร์แล้ว'); usbWrite('GET\n').catch(() => {});
    const dec = new TextDecoderStream(); closed = port.readable.pipeTo(dec.writable);
    reader = dec.readable.getReader(); let buf = '';
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      buf += value; const lines = buf.split('\n'); buf = lines.pop();
      lines.forEach(l => parseLine(l.trim()));
    }
  } catch (e) { if (e.name !== 'NotFoundError') toast('เชื่อมต่อไม่ได้: ' + e.message, true); }
  finally { await disconnectUsb(true); }
}
async function usbWrite(t) { if (!writer) throw new Error('ยังไม่ได้เชื่อมต่อ USB'); await writer.write(t); }
async function disconnectUsb(silent) {
  try { await reader?.cancel(); } catch (e) {}
  try { await closed?.catch(() => {}); } catch (e) {}
  try { await writer?.close(); await writableClosed?.catch(() => {}); } catch (e) {}
  try { await port?.close(); } catch (e) {}
  reader = port = closed = writer = writableClosed = null;
  if (S.mode === 'usb') { setMode('idle'); if (!silent) toast('ตัดการเชื่อมต่อแล้ว'); }
}
function toggleConnect() {
  if (S.mode === 'ble') return toast('ตัดบลูทูธก่อนเชื่อมต่อ USB', true);
  S.mode === 'usb' ? disconnectUsb() : connectUsb();
}

// ---------- Web Bluetooth ----------
// บอร์ดส่งข้อความ CSV: "พบคน,ระยะเมตร,OT2,UART,ไกลเกิน" เช่น "1,1.23,1,0,0" (ระยะ -1 = ไม่มีค่า)
const BLE_SERVICE = 'd4a20000-1000-4bbb-9000-00a1b2c3d4e5';
const BLE_CHAR = 'd4a20001-1000-4bbb-9000-00a1b2c3d4e5';
const BLE_CFG = 'd4a20002-1000-4bbb-9000-00a1b2c3d4e5';
let bleDev;
async function connectBle() {
  if (!navigator.bluetooth) return toast('เบราว์เซอร์นี้ไม่รองรับ Web Bluetooth — ใช้ Chrome หรือ Edge', true);
  if (S.mode === 'usb') return toast('ตัดการเชื่อมต่อ USB ก่อน', true);
  try {
    stopDemo();
    const dev = await navigator.bluetooth.requestDevice({ filters: [{ name: 'ESP32_RADAR' }], optionalServices: [BLE_SERVICE] });
    dev.addEventListener('gattserverdisconnected', () => { bleCfg = null; if (S.mode === 'ble') { setMode('idle'); toast('บลูทูธหลุดการเชื่อมต่อ', true); } });
    const srv = await dev.gatt.connect();
    const svc = await srv.getPrimaryService(BLE_SERVICE);
    const ch = await svc.getCharacteristic(BLE_CHAR);
    try { bleCfg = await svc.getCharacteristic(BLE_CFG); } catch (e) { bleCfg = null; }
    await ch.startNotifications();
    ch.addEventListener('characteristicvaluechanged', e => {
      const [p, d, o, u, f, bx, bz] = new TextDecoder().decode(e.target.value).trim().split(',');
      const dist = parseFloat(d);
      apply({ present: p === '1', dist: dist >= 0 ? dist : null, ot2: +o, uart: u === '1', far: f === '1', x: bx != null ? parseFloat(bx) : 0, z: bz != null ? parseFloat(bz) : null });
    });
    bleDev = dev; setMode('ble'); toast('เชื่อมต่อบลูทูธแล้ว'); await readBleCfg();
  } catch (e) { if (e.name !== 'NotFoundError') toast('เชื่อมต่อบลูทูธไม่ได้: ' + e.message, true); }
}
async function readBleCfg() {
  try { const [a, b] = new TextDecoder().decode(await bleCfg.readValue()).split(',').map(Number); if (a && b) syncZone(a, b); } catch (e) {}
}
function disconnectBle() { bleCfg = null; if (bleDev?.gatt?.connected) bleDev.gatt.disconnect(); setMode('idle'); toast('ตัดบลูทูธแล้ว'); }
function toggleBle() { S.mode === 'ble' ? disconnectBle() : connectBle(); }

// ---------- Demo ----------
function startDemo() {
  if (S.mode === 'usb' || S.mode === 'ble') return toast('ตัดการเชื่อมต่ออุปกรณ์ก่อนใช้โหมดทดลอง', true);
  setMode('demo'); let d = 4, xx = 0, present = false, hold = 0;
  demoTimer = setInterval(() => {
    if (hold-- <= 0) { present = Math.random() < (present ? .75 : .45); hold = 3 + Math.random() * 5 | 0; }
    d = Math.max(.3, Math.min(7.5, d + (Math.random() - .5) * 1.1));
    xx = Math.max(-d * .8, Math.min(d * .8, xx + (Math.random() - .5) * 1.4));
    const inZ = d * 100 >= Z.applied.min && d * 100 <= Z.applied.max;   // จำลองการกรองโซนแบบเดียวกับบอร์ด
    apply({ present: present && inZ, dist: present && inZ ? d : null, x: present && inZ ? xx : 0, z: present && inZ ? 1 + (Math.random() - .5) * .3 : null, ot2: present ? 1 : 0, uart: present, far: present && !inZ });
  }, 1000);
}
function stopDemo() { clearInterval(demoTimer); demoTimer = null; if (S.mode === 'demo') setMode('idle'); }
function toggleDemo() { S.mode === 'demo' ? stopDemo() : startDemo(); }

// ---------- Clock ----------
setInterval(() => {
  if (S.mode === 'idle') return;
  const now = Date.now();
  if (S.mode === 'usb' || S.mode === 'ble') $('connText').textContent = now - S.lastData > 6000 ? 'ไม่มีข้อมูล' : 'เชื่อมต่อแล้ว';
  if (S.present) S.presentMs += now - S.lastTick; S.lastTick = now;
  $('stUp').textContent = dur(Math.floor((now - S.start) / 1000));
  const p = Math.floor(S.presentMs / 1000); $('stPresent').textContent = `${fmt(Math.floor(p / 60))}:${fmt(p % 60)}`;
}, 1000);

buildRadar(); buildChart(); setMode('idle');

// ---------- Connect menu ----------
function onConnectClick(e) {
  e.stopPropagation();
  if (S.mode === 'usb') return disconnectUsb();
  if (S.mode === 'ble') return disconnectBle();
  $('connectMenu').classList.toggle('open');
}
function pickConnect(t) { $('connectMenu').classList.remove('open'); t === 'ble' ? connectBle() : connectUsb(); }
document.addEventListener('click', () => $('connectMenu').classList.remove('open'));
setMode(S.mode);

// ---------- Theme & sound ----------
function setTheme(t) {
  document.documentElement.dataset.theme = t;
  try { localStorage.setItem('radarTheme', t); } catch (e) {}
  document.querySelectorAll('.theme-switch button').forEach(b => b.classList.toggle('active', b.dataset.t === t));
  document.querySelector('meta[name=theme-color]').content = cv('--green-800');
  if (chart) { chart.data.datasets[0].borderColor = cv('--green'); chart.update(); }
}
let actx;
function toggleSound() {
  S.sound = $('soundToggle').checked;
  if (S.sound) { actx = actx || new (window.AudioContext || window.webkitAudioContext)(); beep(); toast('เปิดเสียงแจ้งเตือนแล้ว'); }
}
function beep() {
  if (!actx) return;
  [0, .22].forEach(t => {
    const o = actx.createOscillator(), g = actx.createGain(), at = actx.currentTime + t;
    o.frequency.value = 880; g.gain.setValueAtTime(.15, at); g.gain.exponentialRampToValueAtTime(.001, at + .15);
    o.connect(g); g.connect(actx.destination); o.start(at); o.stop(at + .16);
  });
}
setTheme(document.documentElement.dataset.theme || 'ocean');

// ---------- Detection zone ----------
function bandPath(a, b) {
  const r1 = R * a / 800, r2 = R * b / 800, outer = `M${CX - r2} ${CY}A${r2} ${r2} 0 0 1 ${CX + r2} ${CY}`;
  return r1 < 2 ? outer + 'Z' : `${outer}L${CX + r1} ${CY}A${r1} ${r1} 0 0 0 ${CX - r1} ${CY}Z`;
}
const meter = cm => (cm / 100).toFixed(2);
function renderZone() {
  const dirty = Z.min !== Z.applied.min || Z.max !== Z.applied.max, w = Z.max - Z.min;
  $('zMin').value = Z.min; $('zMax').value = Z.max;
  $('zMin').style.zIndex = Z.min > 400 ? 3 : 1;
  if (document.activeElement !== $('zMinNum')) $('zMinNum').value = meter(Z.min);
  if (document.activeElement !== $('zMaxNum')) $('zMaxNum').value = meter(Z.max);
  $('dualFill').style.left = Z.min / 8 + '%'; $('dualFill').style.width = w / 8 + '%';
  $('rZone').setAttribute('d', bandPath(Z.applied.min, Z.applied.max));
  $('rZoneP').setAttribute('d', bandPath(Z.min, Z.max)); $('rZoneP').classList.toggle('show', dirty);
  const st = $('zoneState'); st.textContent = dirty ? 'ยังไม่ได้ส่ง' : 'ตรงกับบอร์ด'; st.className = 'gauge-status ' + (dirty ? 'pending' : '');
  $('btnSend').disabled = !dirty;
  [['tipMin', Z.min], ['tipMax', Z.max]].forEach(([id, v]) => { const t = $(id); t.textContent = meter(v); t.style.left = v / 8 + '%'; });
  $('tipMin').style.opacity = Math.abs(Z.max - Z.min) < 60 ? 0 : 1;   // กันป้ายซ้อนกันเมื่อโซนแคบมาก
  document.querySelectorAll('.preset').forEach(b => b.classList.toggle('active', +b.dataset.min === Z.min && +b.dataset.max === Z.max));
  $('specZone').textContent = `${meter(Z.applied.min)}–${meter(Z.applied.max)} ม.`;
  $('zoneNote').classList.toggle('warn', Z.min < 30 || w < 50);
  $('zoneNote').innerHTML = '<i class="fa-solid fa-circle-info"></i><span>' +
    (Z.min < 30 ? 'ใกล้เซนเซอร์มาก (ต่ำกว่า 0.30 ม.) ค่าระยะมักแกว่ง ถ้ามีสัญญาณหลอก ลองเพิ่มค่าใกล้สุด'
     : w < 50 ? 'โซนแคบกว่า 0.5 ม. คนที่เดินผ่านเร็วอาจไม่ถูกนับ'
     : `นับว่าพบคนเฉพาะช่วง ${meter(Z.min)}–${meter(Z.max)} ม. สัญญาณนอกช่วงจะถูกเมิน ไฟและเสียงบนบอร์ดจะไม่ทำงาน`) + '</span>';
}
function zoneInput(which) {
  let a = +$('zMin').value, b = +$('zMax').value;
  if (which === 'min' && a > b - GAP) a = b - GAP;
  if (which === 'max' && b < a + GAP) b = a + GAP;
  Z.min = Math.max(1, a); Z.max = Math.min(800, b); renderZone();
}
function zoneNum(which) {
  const v = Math.round(parseFloat($(which === 'min' ? 'zMinNum' : 'zMaxNum').value) * 100);
  if (!isNaN(v)) { if (which === 'min') Z.min = Math.max(1, Math.min(v, Z.max - GAP)); else Z.max = Math.min(800, Math.max(v, Z.min + GAP)); }
  $('zMinNum').value = meter(Z.min); $('zMaxNum').value = meter(Z.max); renderZone();
}
function applyPreset(b) { Z.min = +b.dataset.min; Z.max = +b.dataset.max; renderZone(); }
function revertZone() { Z.min = Z.applied.min; Z.max = Z.applied.max; renderZone(); }
function syncZone(min, max) {   // รับค่าโซนจากบอร์ด
  const wasDirty = Z.min !== Z.applied.min || Z.max !== Z.applied.max, changed = min !== Z.applied.min || max !== Z.applied.max;
  Z.applied = { min, max };
  if (!wasDirty || (Z.min === min && Z.max === max)) { Z.min = min; Z.max = max; }
  if (changed) { renderZone(); chart?.update(); }
}
async function sendZone() {
  const { min, max } = Z;
  try {
    if (S.mode === 'ble') {
      if (!bleCfg) return toast('เฟิร์มแวร์บนบอร์ดยังไม่รองรับการตั้งโซน — อัปโหลดโค้ดใหม่ก่อน', true);
      await bleCfg.writeValue(new TextEncoder().encode(`${min},${max}`));
    } else if (S.mode === 'usb') await usbWrite(`SET,${min},${max}\n`);
    else if (S.mode !== 'demo') return toast('เชื่อมต่ออุปกรณ์ก่อนส่งค่า', true);
    Z.applied = { min, max }; renderZone(); chart.update();
    logEvent('cfg', 'fa-sliders', `ตั้งโซน ${meter(min)}–${meter(max)} ม.`);
    toast(S.mode === 'demo' ? 'ใช้โซนนี้ในโหมดทดลองแล้ว' : 'ส่งค่าไปยังบอร์ดแล้ว');
    if (S.mode === 'ble') readBleCfg();
  } catch (e) { toast('ส่งค่าไม่สำเร็จ: ' + e.message, true); }
}
renderZone();
['zMinNum', 'zMaxNum'].forEach(id => $(id).addEventListener('keydown', e => { if (e.key === 'Enter') e.target.blur(); }));
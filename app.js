/* global Peer, Viewer3D */
// Handy-Web-App von Kivora. Zwei Arten:
// 1. „Kivora öffnen“ (L unten): lädt die Oberfläche von Kivora vom PC und führt jeden api.*-Aufruf
//    über die Verbindung auf dem PC aus (Gegenstück: AppBridge in renderer/app.js, Rolle "app").
// 2. „Nur den PC-Bildschirm ansehen“ (C): Fernwartung wie in Kivora-Viewer.
// Alles in einer Funktion: Die Launcher-Skripte haben eigene globale Namen ($, PREFIX, fmtId …).
(() => {
'use strict';
// Fernwartung (Bildschirm):
// Spricht dasselbe Protokoll wie renderer/viewer.js in Kivora (PeerJS, Rolle "viewer"):
// Daten: m (Maus x/y 0..1), d/u (Taste b), w (Rad v), k (Taste c = KeyboardEvent.code, d = 1/0),
// c (Zwischenablage), q (Qualität), screen (Bildschirm-ID). Der PC ruft danach mit dem Bildschirm-Video an.
const $ = (s) => document.querySelector(s);
const PREFIX = 'clx-launcher-';
const fmtId = (id) => String(id || '').replace(/\D/g, '').replace(/(\d{3})(?=\d)/g, '$1 ');
const params = new URLSearchParams(location.search);

// Über Tailscale geöffnet (http://100.x.x.x:47900/ oder http://<pc>.<tailnet>.ts.net:47900/): Die Seite kommt
// dann direkt von Kivora auf dem PC, und Kivora ist dort auch der Vermittlungsserver (lib/tailnet.js).
const VIA_PC = (() => {
  const hn = location.hostname;
  const m = /^100\.(\d+)\./.exec(hn);
  return (m && +m[1] >= 64 && +m[1] <= 127) || /\.ts\.net$/i.test(hn);
})();
function peerOptions() {
  if (VIA_PC) {
    const secure = location.protocol === 'https:';
    return { host: location.hostname, port: Number(location.port) || (secure ? 443 : 80), path: '/', secure, debug: 1 };
  }
  // Nur für Tests auf dem eigenen Rechner: eigener Vermittlungsserver (?server=localhost:9000).
  const local = ['localhost', '127.0.0.1'].includes(location.hostname);
  const srv = params.get('server');
  if (local && srv && /^[\w.-]+:\d+$/.test(srv)) {
    const [host, port] = srv.split(':');
    return { host, port: Number(port), path: '/', secure: false, debug: 1 };
  }
  return { debug: 1 };
}

// H.264 bevorzugen (wie in Kivora): weniger Verzögerung, Handys dekodieren es per Hardware.
function preferH264(sdp) {
  const lines = sdp.split('\r\n');
  const mi = lines.findIndex((l) => l.startsWith('m=video'));
  if (mi < 0) return sdp;
  const pts = lines.filter((l) => /^a=rtpmap:\d+ H264\//i.test(l)).map((l) => l.slice(9).split(' ')[0]);
  if (!pts.length) return sdp;
  const parts = lines[mi].split(' ');
  const rest = parts.slice(3);
  lines[mi] = [...parts.slice(0, 3), ...pts.filter((p) => rest.includes(p)), ...rest.filter((p) => !pts.includes(p))].join(' ');
  return lines.join('\r\n');
}

// Ist ein PC aus, kann ein anderer PC für ihn einspringen (Einstellungen → Fernwartung → „Für einen anderen PC
// einspringen“). Dessen zusätzliche Adresse ergibt sich aus ID + Passwort (gleiche Rechnung in main.js, remote:setAccount).
async function kontoAlias(id, pw) {
  if (!pw || VIA_PC || !window.crypto?.subtle) return '';
  const te = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', te.encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: te.encode('kivora-konto:' + id), iterations: 200000 }, key, 128);
  return 'konto-' + [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const HINT_KONTO = '\n\nIst ein anderer PC von dir oder einem Freund an? Trage dort in Kivora einmal unter Einstellungen → Fernwartung → „Für einen anderen PC einspringen“ die ID und das Passwort des ausgeschalteten PCs ein. Danach klappt die Anmeldung hier auch, wenn er aus ist.';

/* ---------- Gespeicherte PCs ---------- */
const Saved = {
  list() { try { const l = JSON.parse(localStorage.getItem('handy:pcs') || '[]'); return Array.isArray(l) ? l : []; } catch { return []; } },
  save(entry) {
    const all = this.list();
    const old = all.find((x) => x.id === entry.id) || {};
    const l = all.filter((x) => x.id !== entry.id);
    l.unshift({ ...old, ...entry, name: entry.name || old.name || '' });
    if (!l.some((x) => x.main)) { const own = l.find((x) => x.kind !== 'gast'); if (own) own.main = true; } // der erste eigene PC wird Haupt-PC
    localStorage.setItem('handy:pcs', JSON.stringify(l.slice(0, 8)));
  },
  setMain(id) { localStorage.setItem('handy:pcs', JSON.stringify(this.list().map((x) => ({ ...x, main: x.id === id })))); },
  main() { return this.list().find((x) => x.main) || null; },
  // Reihenfolge beim automatischen Verbinden: Haupt-PC zuerst, dann die zuletzt benutzten, zuletzt Tresore bei Freunden.
  ordered() { const l = this.list(); return [...l.filter((x) => x.main), ...l.filter((x) => !x.main && x.kind !== 'gast'), ...l.filter((x) => x.kind === 'gast')]; },
  remove(id) { localStorage.setItem('handy:pcs', JSON.stringify(this.list().filter((x) => x.id !== id))); },
};

function renderRecent() {
  const box = $('#recent');
  const list = Saved.list();
  if (list.length && !box.dataset.init) { $('#connectForm').hidden = true; box.dataset.init = '1'; }
  const head = [];
  if (list.length) {
    const any = document.createElement('button');
    any.className = 'primary any';
    any.textContent = list.length > 1 ? 'Mit meinem PC verbinden, der gerade an ist' : `Mit ${list[0].name || 'meinem PC'} verbinden`;
    any.onclick = () => L.connectAny();
    const t = document.createElement('div');
    t.className = 'recent-title';
    t.textContent = 'Deine PCs (★ = Haupt-PC, lange drücken = vergessen)';
    const add = document.createElement('button');
    add.className = 'add';
    add.textContent = $('#connectForm').hidden ? '+ Anderen PC hinzufügen (ID + Passwort)' : 'Eingabe ausblenden';
    add.onclick = () => { $('#connectForm').hidden = !$('#connectForm').hidden; renderRecent(); };
    head.push(any, t);
    box.dataset.add = '1';
    queueMicrotask(() => box.append(add));
  }
  box.replaceChildren(...head, ...list.map((pc) => {
    const row = document.createElement('div');
    row.className = 'pc-row';
    const b = document.createElement('button');
    const name = document.createElement('span');
    name.textContent = pc.kind === 'gast' ? `Ersatz: ${pc.name || 'PC eines Freundes'}` : (pc.name || 'PC');
    const id = document.createElement('small');
    id.textContent = fmtId(pc.id);
    b.append(name, id);
    b.onclick = () => L.connect(pc.id, pc.pw || '');
    if (pc.kind === 'gast') { row.append(b); addHold(b, pc); return row; }
    const star = document.createElement('button');
    star.className = 'star' + (pc.main ? ' on' : '');
    star.textContent = pc.main ? '★' : '☆';
    star.title = 'Als Haupt-PC festlegen';
    star.onclick = () => { Saved.setMain(pc.id); renderRecent(); };
    row.append(b, star);
    addHold(b, pc);
    return row;
  }));
}

function addHold(b, pc) {
  let t = 0;
  b.addEventListener('touchstart', () => { t = setTimeout(() => { if (confirm(`„${pc.name || fmtId(pc.id)}“ vergessen?`)) { Saved.remove(pc.id); renderRecent(); } }, 900); }, { passive: true });
  b.addEventListener('touchend', () => clearTimeout(t));
}

// Link aus Kivora (Einstellungen → Ersatz-PC bei Freunden → Aufs Handy): Tresor beim Freund merken.
function askGast(fid, owner, name) {
  const box = document.createElement('form');
  box.className = 'gast-add';
  const p = document.createElement('p');
  p.textContent = `Tresor auf dem PC von ${name || fmtId(fid)} merken. Ist dein eigener PC aus, verbindet sich die App dann dorthin (Mail, Chat, Notizen, Kalender).`;
  const pw = document.createElement('input');
  pw.type = 'password'; pw.placeholder = 'Tresor-Passwort'; pw.required = true; pw.autocomplete = 'off';
  const ok = document.createElement('button');
  ok.type = 'submit'; ok.className = 'primary'; ok.textContent = 'Merken';
  box.append(p, pw, ok);
  box.addEventListener('submit', (e) => {
    e.preventDefault();
    Saved.save({ id: fid, pw: pw.value, name: name || '', kind: 'gast', owner });
    box.remove();
    history.replaceState(null, '', location.pathname);
    renderRecent();
    notice('Gemerkt.');
  });
  $('#recent').before(box);
  pw.focus();
}

/* ---------- 3D-Modelle ohne PC ---------- */
// Am Handy geöffnete Modelle des 3D-Agenten liegen samt 3D-Ansicht in IndexedDB (geschrieben in renderer/models3d.js, keep).
// So lassen sie sich hier auch ansehen, wenn der PC aus ist.
const Models = {
  async run(mode, fn) {
    const db = await new Promise((ok, no) => { const r = indexedDB.open('kivora3d', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
    try { return await new Promise((ok, no) => { const r = fn(db.transaction('kv', mode).objectStore('kv')); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); }); } finally { db.close(); }
  },
  async render() {
    const box = $('#models');
    let list = [];
    try { list = await this.run('readonly', (s) => s.getAll(IDBKeyRange.bound('m:', 'm:\uffff'))); } catch { return; }
    if (!$('#models')) return; // inzwischen läuft Kivora
    box.hidden = !list.length;
    const head = document.createElement('div');
    head.className = 'recent-title';
    head.textContent = '3D-Modelle auf diesem Handy (auch wenn der PC aus ist)';
    box.replaceChildren(head, ...list.sort((a, b) => b.at - a.at).map((m) => {
      const row = document.createElement('div');
      row.className = 'pc-row';
      const b = document.createElement('button');
      if (m.thumb) { const img = document.createElement('img'); img.src = m.thumb; img.alt = ''; b.append(img); }
      const name = document.createElement('span');
      name.textContent = m.name;
      b.append(name);
      b.onclick = () => this.open(m);
      const x = document.createElement('button');
      x.className = 'star'; x.textContent = '✕'; x.title = 'Von diesem Handy löschen';
      x.onclick = async () => { if (confirm(`„${m.name}“ von diesem Handy löschen? Am PC bleibt das Modell.`)) { await this.run('readwrite', (s) => s.delete('m:' + m.id)); this.render(); } };
      row.append(b, x);
      return row;
    }));
  },
  async open(m) {
    try {
      if (!this.ready) {
        const src = await this.run('readonly', (s) => s.get('src'));
        for (const k of ['engine', 'plan', 'viewer']) {
          const url = URL.createObjectURL(new Blob([src[k]], { type: 'text/javascript' }));
          await new Promise((ok, no) => { const s = document.createElement('script'); s.src = url; s.onload = ok; s.onerror = () => no(new Error('Die 3D-Ansicht fehlt.')); document.body.append(s); });
          URL.revokeObjectURL(url);
        }
        this.ready = true;
      }

      new Viewer3D.View(document.body, m.data, { onClose: () => {}, sources: () => this.run('readonly', (s) => s.get('src')) });
    } catch (e) { showStatus('Das Modell ließ sich nicht öffnen: ' + e.message + '\nÖffne es einmal neu, wenn der PC an ist.'); }
  },
};

/* ---------- Hinweise ---------- */
function showStatus(text, button = true) {
  $('#status').hidden = false;
  $('#statusText').textContent = text;
  $('#btnStatusOk').hidden = !button;
}
function hideStatus() { $('#status').hidden = true; }
let noticeTimer = 0;
function notice(text, long) {
  const n = $('#notice');
  n.textContent = text;
  n.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { n.hidden = true; }, long ? 7000 : 3500);
}

/* ---------- Verbindung ---------- */
const C = {
  peer: null, conn: null, call: null, id: '', pw: '', hostName: '', clip: '', quality: localStorage.getItem('handy:quality') || 'smooth',

  connect(id, pw, alias = '') {
    id = String(id).replace(/\D/g, '');
    if (id.length < 6) { showStatus('Bitte die ID des PCs eintragen (steht in Kivora unter „Fernwartung“).'); return; }
    this.cleanup();
    this.id = id; this.pw = pw; this.alias = alias; this.closed = false; this.hostName = '';
    showStatus(`Verbinde mit ${fmtId(id)} …`, false);
    const peer = new Peer(peerOptions());
    this.peer = peer;
    peer.on('open', () => {
      if (peer !== this.peer) return;
      const conn = peer.connect(PREFIX + (alias || id), { reliable: true, metadata: { role: 'viewer', name: deviceName(), pw, from: '' } });
      this.conn = conn;
      conn.on('open', () => showStatus(pw ? 'Verbunden, warte auf den Bildschirm …' : 'Warte, bis am PC jemand auf „Zulassen“ klickt …', false));
      conn.on('data', (d) => this.onData(d));
      conn.on('close', () => this.fail('Verbindung beendet.'));
      conn.on('error', () => this.fail('Verbindungsfehler.'));
      this.timer = setTimeout(() => { if (this.conn === conn && !this.call) this.fail('Keine Antwort vom PC. Ist das Passwort richtig, oder hat am PC niemand „Zulassen“ geklickt?'); }, 75000);
    });
    peer.on('error', (e) => {
      if (peer !== this.peer) return;
      if (e.type === 'peer-unavailable') {
        const off = () => { if (peer === this.peer) this.fail('Der PC ist gerade nicht erreichbar.\nIst er an und läuft Kivora? Stimmt die ID?' + (pw ? HINT_KONTO : '')); };
        if (alias) { off(); return; }
        kontoAlias(id, pw).then((a) => { if (peer !== this.peer) return; if (a) this.connect(id, pw, a); else off(); }).catch(off);
      }
      else if (['network', 'server-error', 'socket-error', 'socket-closed', 'browser-incompatible'].includes(e.type)) this.fail('Keine Verbindung zum Vermittlungsserver. Ist das Handy online?');
    });
    peer.on('call', (call) => {
      if (!this.conn || call.peer !== this.conn.peer) { call.close(); return; }
      this.call = call;
      call.answer(undefined, { sdpTransform: preferH264 });
      call.on('stream', (s) => this.onStream(s));
      call.on('close', () => this.fail('Verbindung beendet.'));
    });
  },

  onStream(s) {
    clearTimeout(this.timer);
    const v = $('#video');
    v.srcObject = s;
    v.play().catch(() => {});
    hideStatus();
    $('#connect').hidden = true;
    $('#view').hidden = false;
    View.reset();
    this.setTitle();
    this.send({ t: 'q', mode: this.quality });
    if ($('#remember').checked) Saved.save({ id: this.id, pw: this.pw, name: this.alias ? '' : this.hostName });
    try { navigator.wakeLock?.request('screen').then((l) => { this.wake = l; }).catch(() => {}); } catch {}
  },

  setTitle() { $('#title').textContent = this.hostName || fmtId(this.id); },

  onData(d) {
    if (!d || typeof d !== 'object') return;
    if (d.t === 'rejected') this.fail('Die Verbindung wurde abgelehnt.\nAm PC muss „Eingehende Verbindungen erlauben“ an sein.');
    else if (d.t === 'busy') this.fail('Der PC wird gerade schon ferngesteuert.');
    else if (d.t === 'error') this.fail(String(d.msg || 'Fehler auf dem PC.').slice(0, 600));
    else if (d.t === 'hello') {
      this.hostName = String(d.name || '').slice(0, 40);
      this.setTitle();
      if (this.call && $('#remember').checked) Saved.save({ id: this.id, pw: this.pw, name: this.alias ? '' : this.hostName });
    } else if (d.t === 'displays') renderScreens(d);
    else if (d.t === 'c' && typeof d.text === 'string') { this.clip = d.text.slice(0, 100000); $('#btnCopyClip').hidden = !this.clip; }
    else if (d.t === 'lock') notice(d.on ? 'Am PC wurde die Steuerung gesperrt (nur ansehen).' : 'Die Steuerung ist wieder frei.');
    else if (d.t === 'hostbusy') notice('Am PC benutzt gerade jemand Maus oder Tastatur.');
    else if (d.t === 'power-ok') notice('Der PC führt den Befehl aus.', true);
    else if (d.t === 'lockscreen') {
      if (!d.on) notice('Der PC ist wieder entsperrt.');
      else if (d.fail) notice('Der PC wurde gesperrt. ' + String(d.fail).slice(0, 300), true);
      else if (d.wait) notice('Der PC wurde gesperrt, der Sperrbildschirm wird geholt …', true);
      else notice('Der PC ist gesperrt. Tippe auf den Bildschirm und gib PIN/Passwort über ⌨ ein.', true);
    }
  },

  send(d) { if (this.conn?.open) { try { this.conn.send(d); } catch {} } },

  fail(msg) {
    if (this.closed) return;
    this.closed = true;
    this.cleanup();
    $('#view').hidden = true;
    $('#connect').hidden = false;
    renderRecent();
    showStatus(msg);
  },

  disconnect() { this.closed = true; this.cleanup(); $('#view').hidden = true; $('#connect').hidden = false; renderRecent(); },

  cleanup() {
    clearTimeout(this.timer);
    Input.releaseAll();
    try { this.wake?.release(); } catch {}
    this.wake = null;
    const { call, conn, peer } = this;
    this.call = null; this.conn = null; this.peer = null;
    try { call?.close(); } catch {}
    try { conn?.close(); } catch {}
    try { peer?.destroy(); } catch {}
    const v = $('#video');
    if (v.srcObject) { v.srcObject = null; }
  },
};

/* ---------- Launcher am Handy ---------- */
// Werte über die Verbindung schicken, ohne dass aus undefined null wird (sonst greifen Standardwerte nicht).
const enc = (v) => (v === undefined ? { u: 1 } : { j: JSON.stringify(v) });
const dec = (x) => (x && typeof x.j === 'string' ? JSON.parse(x.j) : undefined);

const L = {
  peer: null, conn: null, seq: 0, pending: new Map(), listeners: {}, booted: false, id: '', pw: '',

  // Alle gespeicherten PCs der Reihe nach probieren (Haupt-PC zuerst), den ersten nehmen, der an ist.
  connectAny() {
    const l = Saved.ordered();
    if (!l.length) { showStatus('Verbinde dich zuerst einmal mit ID und Passwort, dann merkt sich die App deinen PC.'); return; }
    this.connect(l[0].id, l[0].pw || '', l.slice(1));
  },

  connect(id, pw, queue = [], tried = 1, alias = '') {
    id = String(id).replace(/\D/g, '');
    if (id.length < 6) { showStatus('Bitte die ID des PCs eintragen (steht in Kivora unter „Fernwartung“).'); return; }
    try { this.peer?.destroy(); } catch {}
    this.id = id; this.pw = pw; this.alias = alias; this.done = false;
    const known = Saved.list().find((x) => x.id === id);
    showStatus(alias ? `${known?.name || 'Der PC'} ist aus. Suche einen anderen PC von dir …` : `Verbinde mit ${known?.name || fmtId(id)} …`, false);
    const peer = new Peer(peerOptions());
    this.peer = peer;
    peer.on('open', () => {
      if (peer !== this.peer) return;
      // Tresor beim Freund: Rolle "gast" + eigene ID (der Freund öffnet damit den richtigen Tresor).
      const meta = known?.kind === 'gast' ? { role: 'gast', owner: known.owner, name: deviceName(), pw } : { role: 'app', name: deviceName(), pw, ...(alias ? { as: known?.name || '', vpw: known?.vpw || '' } : {}) };
      const conn = peer.connect(PREFIX + (alias || id), { reliable: true, metadata: meta });
      this.conn = conn;
      conn.on('data', (d) => { if (conn === this.conn) this.onData(d); });
      conn.on('close', () => { if (conn === this.conn) this.lost(); });
      conn.on('error', () => { if (conn === this.conn) this.lost(); });
      this.timer = setTimeout(() => { if (!this.booted && conn === this.conn) this.fail('Keine Antwort vom PC. Läuft dort Kivora in der neuesten Version?'); }, 45000);
    });
    peer.on('error', (e) => {
      if (peer !== this.peer) return;
      if (e.type === 'peer-unavailable') {
        if (this.booted) return; // z. B. Prüfung, ob der Haupt-PC wieder an ist
        clearTimeout(this.timer);
        // Erst schauen, ob ein anderer eigener PC für diesen einspringt, dann den nächsten gespeicherten PC probieren.
        const next = () => {
          if (peer !== this.peer) return;
          const n = queue[0];
          if (n) { this.conn = null; this.connect(n.id, n.pw || '', queue.slice(1), tried + 1); return; }
          const name = known?.name ? `„${known.name}“ (ID ${fmtId(id)})` : `Der PC mit der ID ${fmtId(id)}`;
          this.fail((tried > 1 ? 'Keiner deiner gespeicherten PCs ist gerade erreichbar.\nIst einer an und läuft dort Kivora?' : `${name} ist gerade nicht erreichbar.\nIst er an und läuft dort Kivora?`)
            + (known?.kind === 'gast' ? '' : HINT_KONTO));
        };
        if (alias || known?.kind === 'gast') { next(); return; }
        kontoAlias(id, pw).then((a) => { if (peer !== this.peer) return; if (a) this.connect(id, pw, queue, tried, a); else next(); }).catch(next);
      } else if (['network', 'server-error', 'socket-error', 'socket-closed', 'browser-incompatible'].includes(e.type)) this.lost();
    });
    peer.on('disconnected', () => { if (this.booted && !peer.destroyed) setTimeout(() => { try { peer.reconnect(); } catch {} }, 2000); });
  },

  onData(d) {
    if (!d || typeof d !== 'object') return;
    if (d.t === 'error') this.fail(String(d.msg || 'Fehler am PC.').slice(0, 500));
    else if (d.t === 'vaultpw') this.askVaultPw(d.wrong);
    else if (d.t === 'ready') {
      this.gast = !!d.gast;
      this.hostName = String(d.name || '').slice(0, 40);
      const known = Saved.list().find((x) => x.id === this.id);
      if (known?.kind === 'gast') Saved.save({ id: this.id, pw: this.pw });
      else if ($('#remember')?.checked !== false) Saved.save({ id: this.id, pw: this.pw, name: this.alias ? '' : this.hostName });
      // Merken, bei welchem Freund die eigene Umgebung liegt (siehe offerVault).
      if (this.alias && d.gast && d.hostId && d.empty && Saved.list().some((x) => x.id === this.id)) Saved.save({ id: this.id, place: { id: String(d.hostId).replace(/\D/g, ''), name: this.hostName } });
      showStatus('Lade Kivora …', false);
      this.conn.send({ t: 'bundle' });
    } else if (d.t === 'bundle') this.boot(d).catch((e) => this.fail('Kivora ließ sich nicht starten: ' + e.message));
    else if (d.t === 'res') {
      const p = this.pending.get(d.id);
      if (!p) return;
      this.pending.delete(d.id);
      clearTimeout(p.timer);
      if (d.ok) p.resolve(dec(d.data)); else p.reject(new Error(d.error || 'Fehler am PC'));
    } else if (d.t === 'ev') {
      const args = Array.isArray(d.a) ? d.a.map(dec) : [];
      for (const cb of this.listeners[d.n] || []) { try { cb(...args); } catch (e) { console.warn(e); } }
    }
  },

  call(m, args) {
    return new Promise((resolve, reject) => {
      if (!this.conn?.open) { reject(new Error('Keine Verbindung zum PC.')); return; }
      const id = ++this.seq;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('Der PC antwortet nicht.')); }, 5 * 60 * 1000);
      this.pending.set(id, { resolve, reject, timer });
      this.conn.send({ t: 'call', id, m, a: args.map(enc) });
    });
  },

  // Ersatz für window.api aus preload.js: alles läuft auf dem PC, außer was nur auf dem Handy Sinn ergibt.
  makeApi() {
    const local = {
      getZoom: () => 1,
      zoomStep: async () => {}, zoomState: async () => ({}),
      winNavMenu: async () => {}, winGoMain: async () => {}, winShow: async () => {},
      winDetach: async () => { throw new Error('Am Handy nicht verfügbar.'); },
      remoteOpenViewer: async () => { throw new Error('Am Handy: oben „Bildschirm“ benutzen.'); },
      openExternal: async (url) => { const u = String(url || ''); if (/^(https?:|mailto:)/i.test(u)) window.open(u, '_blank', 'noopener'); },
    };
    return new Proxy({}, {
      get: (_, name) => {
        if (typeof name !== 'string') return undefined;
        if (local[name]) return local[name];
        if (/^on[A-Z]/.test(name)) return (cb) => { (this.listeners[name] ||= []).push(cb); };
        return (...a) => this.call(name, a);
      },
    });
  },

  async boot(b) {
    clearTimeout(this.timer);
    const doc = new DOMParser().parseFromString(String(b.html || ''), 'text/html');
    doc.querySelectorAll('script').forEach((s) => s.remove());
    window.HANDY_CLIENT = true;
    window.api = this.makeApi();
    document.head.querySelectorAll('link[rel="stylesheet"]').forEach((l) => l.remove());
    const style = document.createElement('style');
    style.textContent = String(b.css || '');
    document.head.append(style);
    document.body.className = doc.body.className;
    document.body.replaceChildren(...[...doc.body.childNodes].map((n) => document.importNode(n, true)));
    this.booted = true;
    for (const s of b.scripts || []) {
      const url = URL.createObjectURL(new Blob([s.code], { type: 'text/javascript' }));
      await new Promise((resolve, reject) => {
        const el = document.createElement('script');
        el.src = url;
        el.onload = resolve;
        el.onerror = () => reject(new Error(s.name + ' fehlt'));
        document.body.append(el);
      });
      URL.revokeObjectURL(url);
    }
    this.setupPanes();
    this.addToolbar();
    this.watchMain();
    if (this.alias) try { window.toast?.(`${Saved.list().find((x) => x.id === this.id)?.name || 'Dein PC'} ist aus. ${this.gast ? `Du bist in deiner eigenen Umgebung, sie läuft bei „${this.hostName}“.` : `Du bist jetzt auf „${this.hostName}“.`}`); } catch {}
    else this.offerVault();
  },

  // Umgebung beim Freund ist mit einem eigenen Tresor-Passwort verschlossen: einmal fragen, dann merken.
  askVaultPw(wrong) {
    const { id, pw } = this;
    this.done = true;
    clearTimeout(this.timer);
    try { this.peer?.destroy(); } catch {}
    this.peer = null; this.conn = null;
    hideStatus();
    document.querySelector('.gast-add')?.remove();
    const box = document.createElement('form');
    box.className = 'gast-add';
    const p = document.createElement('p');
    p.textContent = (wrong ? 'Das Tresor-Passwort war falsch. ' : '') + 'Deine Umgebung auf diesem PC ist mit deinem Tresor-Passwort geschützt (an deinem PC: Einstellungen → Ersatz-PC bei Freunden).';
    const inp = document.createElement('input');
    inp.type = 'password'; inp.placeholder = 'Tresor-Passwort'; inp.required = true; inp.autocomplete = 'off';
    const ok = document.createElement('button');
    ok.type = 'submit'; ok.className = 'primary'; ok.textContent = 'Öffnen';
    box.append(p, inp, ok);
    box.addEventListener('submit', (e) => {
      e.preventDefault();
      Saved.save({ id, pw, vpw: inp.value });
      box.remove();
      this.connect(id, pw);
    });
    $('#recent').before(box);
    inp.focus();
  },

  // Wieder am eigenen PC, und die Umgebung beim Freund ist noch leer: anbieten, die eigenen Daten dort abzulegen.
  async offerVault() {
    const known = Saved.list().find((x) => x.id === this.id);
    const place = known?.place;
    if (!place?.id) return;
    const forget = () => Saved.save({ id: this.id, place: null });
    let cfg;
    try { cfg = await window.api.gastOwnerGet(); } catch { return; }
    if (cfg.places.some((p) => p.id === place.id)) { forget(); return; }
    this.bar(`Chats, Notizen, Kalender und Mail-Zugänge verschlüsselt bei „${place.name || fmtId(place.id)}“ ablegen? Dann hast du sie dort auch, wenn dieser PC aus ist.`, 'Ja', async () => {
      try {
        await window.api.gastOwnerSet({ places: [...cfg.places, { id: place.id, name: place.name }], ...(cfg.hasPw ? {} : { pw: this.pw }) });
        forget();
        window.toast?.('Eingerichtet. Dein PC legt alles in den nächsten 10 Minuten dort ab, wenn beide PCs an sind.');
      } catch (e) { window.toast?.(e.message, true); }
    }, forget);
  },

  // Läuft gerade ein Ersatz-PC: regelmäßig prüfen, ob der Haupt-PC wieder an ist, und den Wechsel anbieten.
  watchMain() {
    // Eingesprungener PC: auf den PC warten, bei dem man sich eigentlich angemeldet hat.
    const main = (this.alias && Saved.list().find((x) => x.id === this.id)) || Saved.main();
    if (!main || (main.id === this.id && !this.alias)) return;
    const check = () => {
      if (!this.peer || this.peer.destroyed || this.done) return;
      let c;
      try { c = this.peer.connect(PREFIX + main.id, { reliable: true, metadata: { role: 'ping' } }); } catch { return; }
      const t = setTimeout(() => { try { c.close(); } catch {} }, 10000);
      c.on('open', () => { clearTimeout(t); try { c.close(); } catch {} clearInterval(this.mainTimer); this.offerMain(main); });
    };
    this.mainTimer = setInterval(check, 45000);
    setTimeout(check, 5000);
  },

  offerMain(main) {
    this.bar(`Dein Haupt-PC „${main.name || fmtId(main.id)}“ ist wieder an.`, 'Wechseln', () => { this.done = true; sessionStorage.setItem('handy:auto', JSON.stringify({ id: main.id, pw: main.pw || '', mode: 'app' })); location.reload(); });
  },

  bar(text, label, onOk, onClose) {
    if (document.querySelector('.handy-main')) return;
    const bar = document.createElement('div');
    bar.className = 'handy-main';
    bar.style.cssText = 'position:fixed;left:8px;right:8px;top:calc(8px + env(safe-area-inset-top));z-index:9999;display:flex;gap:8px;align-items:center;padding:10px 12px;border-radius:12px;background:#22163a;color:#fff;box-shadow:0 8px 30px rgba(0,0,0,.35);font-size:14px';
    const txt = document.createElement('span');
    txt.style.flex = '1';
    txt.textContent = text;
    const go = document.createElement('button');
    go.textContent = label;
    go.style.cssText = 'padding:8px 12px;border-radius:9px;border:0;background:#7c4dff;color:#fff;font:inherit;font-weight:600';
    go.onclick = () => { bar.remove(); onOk(); };
    const x = document.createElement('button');
    x.textContent = '✕';
    x.style.cssText = 'padding:6px 10px;border-radius:9px;border:0;background:transparent;color:#fff;font:inherit';
    x.onclick = () => { bar.remove(); onClose?.(); };
    bar.append(txt, go, x);
    document.body.append(bar);
  },

  // Listen + Detail (Mail, Chat, Agents, Teamraum): am Handy erst die Liste, nach dem Antippen das Detail.
  setupPanes() {
    const layouts = () => document.querySelectorAll('.mail, .agents-layout');
    const back = document.createElement('button');
    back.className = 'btn handy-back';
    back.hidden = true;
    back.textContent = '← Liste';
    back.onclick = () => { layouts().forEach((l) => l.classList.remove('show-detail')); back.hidden = true; };
    document.querySelector('.titlebar')?.prepend(back);
    document.addEventListener('click', (e) => {
      const t = e.target;
      if (!(t instanceof Element)) return;
      if (t.closest('#nav, .nav-bottom')) { layouts().forEach((l) => l.classList.remove('show-detail')); back.hidden = true; return; }
      const item = t.closest('.mail-item, .agent-item, .conv-item, .conv-new');
      if (!item) return;
      const btn = t.closest('button');
      if (btn && btn !== item && item.contains(btn)) return; // Knöpfe im Eintrag (Umbenennen, Löschen …)
      const layout = item.closest('.mail, .agents-layout');
      if (!layout) return;
      layout.classList.add('show-detail');
      back.hidden = false;
    }, true);
  },

  // Zusätzliche Knöpfe in der Leiste: Bildschirm ansehen, Trennen.
  addToolbar() {
    const nav = document.querySelector('.nav-bottom');
    if (!nav) return;
    // Tresor beim Freund: dessen Bildschirm gibt es nicht.
    if (this.gast || Saved.list().find((x) => x.id === this.id)?.kind === 'gast') return;
    const mk = (label, icon, fn) => {
      const b = document.createElement('button');
      b.innerHTML = `<i data-icon="${icon}"></i><span></span>`;
      b.querySelector('span').textContent = label;
      b.onclick = fn;
      return b;
    };
    const iconSvg = (n) => document.querySelector(`#nav i[data-icon="${n}"]`)?.innerHTML || '';
    const screenBtn = mk('Bildschirm', 'display', () => { sessionStorage.setItem('handy:auto', JSON.stringify({ id: this.id, pw: this.pw, mode: 'screen' })); location.reload(); });
    screenBtn.querySelector('i').innerHTML = iconSvg('display');
    nav.append(screenBtn);
  },

  lost() {
    if (this.done) return;
    if (!this.booted) { this.fail('Die Verbindung zum PC wurde getrennt.\nLäuft am PC die neueste Launcher-Version (Einstellungen → Nach Updates suchen)?'); return; }
    this.done = true;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error('Verbindung getrennt.')); }
    this.pending.clear();
    const again = () => { sessionStorage.setItem('handy:auto', JSON.stringify({ id: this.id, pw: this.pw, mode: 'app' })); location.reload(); };
    if (document.visibilityState === 'hidden') { document.addEventListener('visibilitychange', again, { once: true }); return; }
    const o = document.createElement('div');
    o.className = 'handy-lost';
    o.style.cssText = 'position:fixed;inset:0;z-index:99999;display:grid;place-items:center;background:rgba(10,5,20,.75);padding:20px';
    o.innerHTML = '<div style="background:#22163a;color:#fff;border-radius:14px;padding:20px;max-width:340px;text-align:center"><p style="margin:0 0 14px">Die Verbindung zum PC ist getrennt.</p><button style="padding:12px 20px;border-radius:10px;border:0;background:#7c4dff;color:#fff;font:inherit;font-weight:600">Neu verbinden</button></div>';
    o.querySelector('button').onclick = again;
    document.body.append(o);
  },

  fail(msg) {
    if (this.done) return;
    this.done = true;
    clearTimeout(this.timer);
    if (this.booted) { this.done = false; this.lost(); return; }
    try { this.conn?.close(); } catch {}
    try { this.peer?.destroy(); } catch {}
    this.peer = null; this.conn = null;
    showStatus(msg);
  },
};

function deviceName() {
  const ua = navigator.userAgent;
  const kind = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android-Handy' : 'Handy';
  return `${kind} (Handy-App)`;
}

function renderScreens(d) {
  const list = Array.isArray(d.list) ? d.list : [];
  const box = $('#screens');
  box.replaceChildren(...(list.length > 1 ? list : []).map((s) => {
    const b = document.createElement('button');
    b.textContent = String(s.n);
    b.className = s.id === d.current ? 'active' : '';
    b.onclick = () => C.send({ t: 'screen', id: s.id });
    return b;
  }));
}

/* ---------- Zoom / Verschieben (nur auf dem Handy) ---------- */
const View = {
  s: 1, x: 0, y: 0,
  reset() { this.s = 1; this.x = 0; this.y = 0; this.apply(); },
  clamp() {
    const st = $('#stage').getBoundingClientRect();
    this.s = Math.min(6, Math.max(1, this.s));
    this.x = Math.min(0, Math.max(st.width - st.width * this.s, this.x));
    this.y = Math.min(0, Math.max(st.height - st.height * this.s, this.y));
  },
  apply() {
    this.clamp();
    $('#video').style.transform = `translate(${this.x}px, ${this.y}px) scale(${this.s})`;
    $('#btnZoomReset').hidden = this.s <= 1.01;
  },
};

/* ---------- Eingaben ---------- */
const Input = {
  buttons: new Set(), keys: new Set(), rightNext: false, lastTap: null,

  // Fingerposition -> Position auf dem PC-Bildschirm (0..1), null außerhalb des Bildes.
  rel(cx, cy) {
    const v = $('#video');
    const r = v.getBoundingClientRect();
    const vw = v.videoWidth, vh = v.videoHeight;
    if (!vw || !vh) return null;
    const sc = Math.min(r.width / vw, r.height / vh);
    const w = vw * sc, h = vh * sc;
    const x = (cx - (r.left + (r.width - w) / 2)) / w;
    const y = (cy - (r.top + (r.height - h) / 2)) / h;
    if (x < 0 || x > 1 || y < 0 || y > 1) return null;
    return { x, y };
  },

  click(p, b = 0) {
    C.send({ t: 'm', x: p.x, y: p.y });
    C.send({ t: 'd', b });
    C.send({ t: 'u', b });
  },

  key(code, down) {
    if (down) this.keys.add(code); else this.keys.delete(code);
    C.send({ t: 'k', c: code, d: down ? 1 : 0 });
  },
  press(codes) {
    for (const c of codes) this.key(c, true);
    for (const c of [...codes].reverse()) this.key(c, false);
  },

  releaseAll() {
    for (const c of this.keys) C.send({ t: 'k', c, d: 0 });
    for (const b of this.buttons) C.send({ t: 'u', b });
    this.keys.clear(); this.buttons.clear();
  },

  // Text über die Zwischenablage des PCs einfügen: geht mit allen Zeichen (Umlaute, Sonderzeichen).
  async typeText(text) {
    if (!text) return;
    C.send({ t: 'c', text });
    await new Promise((r) => setTimeout(r, 250));
    this.press(['ControlLeft', 'KeyV']);
  },

  setup() {
    const stage = $('#stage');
    let one = null; // { x, y, t, moved, dragging, long, timer }
    let two = null; // { d, mx, my, s, x, y, zooming, scrollAcc }
    const dist = (a, b) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    const mid = (a, b) => ({ x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 });

    const endOne = () => { if (one) clearTimeout(one.timer); if (one?.dragging) { C.send({ t: 'u', b: 0 }); this.buttons.delete(0); } one = null; };

    stage.addEventListener('touchstart', (e) => {
      e.preventDefault();
      closePanels();
      if (!C.call) return;
      if (e.touches.length === 1) {
        const t = e.touches[0];
        one = { x: t.clientX, y: t.clientY, t: Date.now(), moved: false, dragging: false, long: false };
        one.timer = setTimeout(() => {
          if (!one || one.moved) return;
          const p = this.rel(one.x, one.y);
          if (p) { this.click(p, 2); one.long = true; if (navigator.vibrate) navigator.vibrate(30); }
        }, 550);
      } else if (e.touches.length === 2) {
        endOne();
        const [a, b] = e.touches;
        const m = mid(a, b);
        two = { d: dist(a, b), mx: m.x, my: m.y, s: View.s, x: View.x, y: View.y, zooming: View.s > 1.01, lastY: m.y };
      }
    }, { passive: false });

    stage.addEventListener('touchmove', (e) => {
      e.preventDefault();
      if (!C.call) return;
      if (e.touches.length === 1 && one && !one.long) {
        const t = e.touches[0];
        if (!one.moved && Math.hypot(t.clientX - one.x, t.clientY - one.y) < 10) return;
        if (!one.moved) {
          one.moved = true;
          clearTimeout(one.timer);
          const p0 = this.rel(one.x, one.y);
          if (p0) { C.send({ t: 'm', x: p0.x, y: p0.y }); C.send({ t: 'd', b: 0 }); this.buttons.add(0); one.dragging = true; }
        }
        const p = this.rel(t.clientX, t.clientY);
        if (p && one.dragging) C.send({ t: 'm', x: p.x, y: p.y });
      } else if (e.touches.length === 2 && two) {
        const [a, b] = e.touches;
        const d = dist(a, b);
        const m = mid(a, b);
        const ratio = d / two.d;
        if (!two.zooming && Math.abs(ratio - 1) > 0.12) two.zooming = true;
        if (two.zooming) {
          // Punkt unter den Fingern bleibt unter den Fingern.
          const st = $('#stage').getBoundingClientRect();
          const cx = (two.mx - st.left - two.x) / two.s, cy = (two.my - st.top - two.y) / two.s;
          View.s = two.s * ratio;
          View.clamp();
          View.x = m.x - st.left - cx * View.s;
          View.y = m.y - st.top - cy * View.s;
          View.apply();
        } else {
          // Ohne Zoom: zwei Finger hoch/runter = Mausrad.
          const dy = m.y - two.lastY;
          two.lastY = m.y;
          const p = this.rel(m.x, m.y);
          if (p && Math.abs(dy) >= 1) { C.send({ t: 'm', x: p.x, y: p.y }); C.send({ t: 'w', v: dy * 4 }); }
        }
      }
    }, { passive: false });

    stage.addEventListener('touchend', (e) => {
      e.preventDefault();
      if (!C.call) { one = null; two = null; return; }
      if (e.touches.length === 0) {
        if (one && !one.moved && !one.long && Date.now() - one.t < 550) {
          clearTimeout(one.timer);
          let p = this.rel(one.x, one.y);
          // Doppelklick: zweites Tippen auf dieselbe Stelle setzen (Finger treffen nie ganz genau).
          const lt = this.lastTap;
          if (p && lt && Date.now() - lt.t < 450 && Math.hypot(one.x - lt.cx, one.y - lt.cy) < 30) p = lt.p;
          if (p) {
            const b = this.rightNext ? 2 : 0;
            this.rightNext = false;
            $('#btnRightClick').classList.remove('active');
            this.click(p, b);
            this.lastTap = { t: Date.now(), cx: one.x, cy: one.y, p };
          }
        }
        endOne();
        two = null;
      } else if (e.touches.length === 1) {
        two = null; // vom Zwei-Finger-Wischen bleibt ein Finger übrig: nichts tun
        one = null;
      }
    }, { passive: false });
    stage.addEventListener('touchcancel', () => { endOne(); two = null; });

    // Maus (zum Ausprobieren am Rechner)
    stage.addEventListener('mousedown', (e) => { const p = this.rel(e.clientX, e.clientY); if (p && C.call) { C.send({ t: 'm', ...p }); C.send({ t: 'd', b: e.button }); this.buttons.add(e.button); } });
    stage.addEventListener('mousemove', (e) => { const p = this.rel(e.clientX, e.clientY); if (p && C.call) C.send({ t: 'm', ...p }); });
    window.addEventListener('mouseup', (e) => { if (this.buttons.has(e.button)) { C.send({ t: 'u', b: e.button }); this.buttons.delete(e.button); } });
    stage.addEventListener('contextmenu', (e) => e.preventDefault());
  },
};

/* ---------- Oberfläche ---------- */
function closePanels() { $('#menu').hidden = true; }

function setupUi() {
  $('#connectForm').addEventListener('submit', (e) => {
    e.preventDefault();
    if (e.submitter?.dataset.mode === 'screen') C.connect($('#pcId').value, $('#pcPw').value);
    else L.connect($('#pcId').value, $('#pcPw').value);
  });
  $('#pcId').addEventListener('input', (e) => {
    const digits = e.target.value.replace(/\D/g, '').slice(0, 12);
    e.target.value = fmtId(digits);
  });
  $('#btnStatusOk').onclick = hideStatus;
  $('#btnDisconnect').onclick = () => C.disconnect();
  $('#btnZoomReset').onclick = () => View.reset();
  $('#btnKeyboard').onclick = () => {
    const k = $('#keys');
    k.hidden = !k.hidden;
    if (!k.hidden) $('#textIn').focus();
  };
  $('#btnMenu').onclick = () => { $('#menu').hidden = !$('#menu').hidden; markQuality(); };
  $('#textForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const t = $('#textIn').value;
    $('#textIn').value = '';
    await Input.typeText(t);
  });
  for (const b of document.querySelectorAll('[data-key]')) b.onclick = () => Input.press([b.dataset.key]);
  for (const b of document.querySelectorAll('[data-combo]')) b.onclick = () => Input.press(b.dataset.combo.split('+'));
  for (const b of document.querySelectorAll('[data-q]')) {
    b.onclick = () => { C.quality = b.dataset.q; localStorage.setItem('handy:quality', C.quality); C.send({ t: 'q', mode: C.quality }); markQuality(); closePanels(); };
  }
  const wheel = (v) => { const p = Input.rel(innerWidth / 2, innerHeight / 2); if (p) C.send({ t: 'm', ...p }); C.send({ t: 'w', v }); };
  $('#btnScrollUp').onclick = () => wheel(360);
  $('#btnScrollDown').onclick = () => wheel(-360);
  $('#btnRightClick').onclick = () => { Input.rightNext = !Input.rightNext; $('#btnRightClick').classList.toggle('active', Input.rightNext); closePanels(); if (Input.rightNext) notice('Jetzt dort tippen, wo du rechtsklicken willst.'); };
  $('#btnCopyClip').onclick = async () => {
    try { await navigator.clipboard.writeText(C.clip); notice('Kopiert.'); } catch { notice('Kopieren ging nicht.'); }
    closePanels();
  };
  $('#btnFullscreen').onclick = () => {
    closePanels();
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else document.documentElement.requestFullscreen?.().then(() => screen.orientation?.lock?.('landscape').catch(() => {})).catch(() => {});
  };
  window.addEventListener('resize', () => View.apply());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') Input.releaseAll();
    else if (C.call && !C.wake) { try { navigator.wakeLock?.request('screen').then((l) => { C.wake = l; }).catch(() => {}); } catch {} }
  });
}

function markQuality() { for (const b of document.querySelectorAll('[data-q]')) b.classList.toggle('active', b.dataset.q === C.quality); }

setupUi();
Input.setup();
renderRecent();
Models.render();
const gastId = (params.get('gast') || '').replace(/\D/g, '');
const gastOwner = (params.get('owner') || '').replace(/\D/g, '');
if (gastId && gastOwner) askGast(gastId, gastOwner, String(params.get('name') || '').slice(0, 40));
const pre = (params.get('id') || '').replace(/\D/g, '');
if (pre) {
  $('#pcId').value = fmtId(pre);
  const saved = Saved.list().find((x) => x.id === pre);
  if (saved?.pw) $('#pcPw').value = saved.pw;
} else if (Saved.list()[0]) {
  $('#pcId').value = fmtId(Saved.list()[0].id);
}
try {
  const auto = JSON.parse(sessionStorage.getItem('handy:auto') || 'null');
  sessionStorage.removeItem('handy:auto');
  if (auto?.id) {
    $('#pcId').value = fmtId(auto.id);
    $('#pcPw').value = auto.pw || '';
    if (auto.mode === 'screen') C.connect(auto.id, auto.pw || ''); else L.connect(auto.id, auto.pw || '');
  }
} catch {}
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();

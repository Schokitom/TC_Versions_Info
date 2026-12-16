/* ==========================================================================
 * S+L Explorer · PDF-Vergleich (pdf-vergleich-v5.js)
 * --------------------------------------------------------------------------
 * Eigenständiges Modul – hängt sich selbst in die index.html ein:
 *   · Vergleichs-Button in Dateitabelle + Versions-Modal (nur PDFs)
 *   · "Vergleich starten ▶" in der Toolbar
 *   · Vollbild-Overlay: Überlagerung / Schieberegler / Nebeneinander
 *   · Änderungsbericht auf Basis einer Pixel-Differenz (20×20-Raster)
 * Einbinden: <script src="pdf-vergleich-v5.js"></script> nach den anderen Modulen.
 * Nutzt aus der index.html: allFiles, searchResultFiles, accessToken,
 *   DL_PROXY_URL, DL_TC_BASE, #tableBody, #modalBody, .toolbar
 * PDF.js wird bei Bedarf von cdnjs nachgeladen, falls nicht vorhanden.
 * v2: Versionen über mehrere Download-Wege mit Größenprüfung; scharfe Darstellung
 *     (sichtbarer Ausschnitt wird bei Zoom/Scroll vektoriell neu gerendert).
 * v3: Versions-Download unabhängig von persistenter ID; Prüfung gegen neueste Version.
 * v4: IDs korrigiert – f.id = feste Datei-ID, f.versionId = aktuelle Version.
 *     Ältere Version: TC files/fs/{Datei-ID}/downloadurl?versionId=…
 * v5: Zoom und Bildausschnitt bleiben beim Wechsel des Modus erhalten.
 * ========================================================================== */

// ---------- State ----------
let compareA = null;            // { key, dlId, name, path, label }
let compareB = null;
const cmpItems    = new Map();  // key -> Auswahl-Item
const cmpBufCache = new Map();  // key -> Promise<ArrayBuffer>
let cmp = null;                 // Zustand des geöffneten Overlays (null = geschlossen)

const CMP_RENDER_TARGET  = 3200;   // längste Seitenkante in px (Analyse + Anzeige). A0-Details: 4000+ (Speicher!)
const CMP_GRID           = 20;     // Raster für den Änderungsbericht (20×20 Felder)
const CMP_BUF_CACHE_MAX  = 8;      // max. gecachte PDFs (ArrayBuffer)
const CMP_PAGE_CACHE_MAX = 2;      // max. gerenderte Seitenpaare im Speicher
const CMP_MAX_ZOOM       = 8;      // max. Zoom (Ausschnitt wird scharf nachgerendert)
const CMP_SHARP_DELAY    = 120;    // ms Ruhe nach Zoom/Scroll, bevor scharf nachgerendert wird
const CMP_TINT_A    = [37, 99, 235];        // Blau für Datei A
const CMP_DIFF_RGBA = [235, 20, 45, 230];   // Rot für Differenzpixel
const CMP_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M4 3h9l3 3v11H4z"/><path d="M8 7h9l3 3v11H8z"/></svg>';

const $cmp = id => document.getElementById(id);

// ---------- Hilfsfunktionen ----------
function cmpIsPdf(name) { return /\.pdf$/i.test(name || ''); }
function cmpEsc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function cmpShort(s, n = 30) { s = String(s || ''); return s.length <= n ? s : s.slice(0, n - 12) + '…' + s.slice(-11); }
function cmpDir(p) {   // Ordnerpfad normalisieren (_path evtl. inkl. Dateiname)
  return String(p || '').replace(/\\/g, '/').replace(/\/[^/]*\.[a-z0-9]{2,5}$/i, '').replace(/\/+$/, '').toLowerCase();
}
function cmpFmt(n) { return Number(n).toLocaleString('de-DE'); }

// ---------- Auswahl-Items ----------
// Trimble: f.id = feste Datei-ID (für alle Versionen gleich, = versionId von v1),
//          f.versionId = aktuelle Version. Download über Proxy mit Datei-ID liefert die aktuelle Version.
function cmpItemFromFile(f) {
  const fileId = f.id || f.versionId || f.identifier;
  const cur = f.versionId || fileId;
  return { key: 'v:' + cur, dlId: fileId, ver: false, fileId, versionId: cur, latestId: cur,
           name: f.name, path: f._path || '', label: f.name };
}
function cmpItemFromVersion(f, vId, vNo) {
  const base = cmpItemFromFile(f);
  const label = vNo ? `${f.name} (${vNo})` : f.name;
  if (vId === base.latestId) return { ...base, label };          // aktuelle Version = wie Tabelle
  return { ...base, key: 'v:' + vId, dlId: vId, ver: true, versionId: vId, label };
}
function cmpRole(key) { return compareA?.key === key ? 'A' : compareB?.key === key ? 'B' : ''; }

// HTML für den Vergleichs-Button (leer bei Nicht-PDF)
function compareBtnHtml(item) {
  if (!item || !cmpIsPdf(item.name)) return '';
  cmpItems.set(item.key, item);
  const role = cmpRole(item.key);
  const cls = role ? ` cmp-on cmp-${role.toLowerCase()}` : '';
  return `<button type="button" class="cmp-btn${cls}" data-cmp-key="${cmpEsc(item.key)}" title="Zum Vergleich auswählen"`
       + ` onclick="event.stopPropagation();cmpToggle(this.dataset.cmpKey)">${CMP_ICON}<span class="cmp-badge">${role}</span></button>`;
}

// ---------- Auswahl-Logik (FIFO) ----------
function cmpToggle(key) {
  const item = cmpItems.get(key);
  if (!item) return;
  if (compareA?.key === key)      { compareA = compareB; compareB = null; }   // A abwählen → B rückt nach
  else if (compareB?.key === key) { compareB = null; }
  else if (!compareA)             { compareA = item; }
  else if (!compareB)             { compareB = item; }
  else                            { compareA = compareB; compareB = item; }   // 3. Klick: alte B → A, neu → B
  if (compareA && compareB && compareB.key === key && cmpDir(compareA.path) !== cmpDir(compareB.path)) {
    cmpToast('Achtung: Dateien aus unterschiedlichen Ordnern', 'warn');
  }
  cmpUpdateUI();
}
function cmpReset() { compareA = compareB = null; cmpUpdateUI(); }

function cmpUpdateUI() {
  document.querySelectorAll('.cmp-btn[data-cmp-key]').forEach(btn => {
    const role = cmpRole(btn.dataset.cmpKey);
    btn.classList.toggle('cmp-on', !!role);
    btn.classList.toggle('cmp-a', role === 'A');
    btn.classList.toggle('cmp-b', role === 'B');
    const badge = btn.querySelector('.cmp-badge');
    if (badge) badge.textContent = role;
  });
  const chip = $cmp('cmpSelChip');
  ['cmpStartBtn', 'cmpStartBtnModal'].forEach(id => {      // Toolbar + Versions-Modal
    const start = $cmp(id);
    if (!start) return;
    start.hidden = !(compareA && compareB);
    start.title = compareA && compareB ? `A: ${compareA.label}\nB: ${compareB.label}` : '';
  });
  if (chip) {
    chip.hidden = !compareA;
    chip.title = [compareA && 'A: ' + compareA.label, compareB && 'B: ' + compareB.label].filter(Boolean).join('\n');
    chip.innerHTML = !compareA ? '' :
      `<span class="cmp-tag a">A</span>${cmpEsc(cmpShort(compareA.label))}`
      + `<span class="cmp-tag b">B</span>${compareB ? cmpEsc(cmpShort(compareB.label)) : '<i>zweite Datei wählen …</i>'}`
      + `<button type="button" onclick="cmpReset()" title="Auswahl aufheben">✕</button>`;
  }
}

function cmpToast(msg, kind = 'info') {
  let el = $cmp('cmpToast');
  if (!el) { el = document.createElement('div'); el.id = 'cmpToast'; document.body.appendChild(el); }
  el.className = `cmp-toast ${kind}`;
  el.textContent = msg;
  void el.offsetWidth;
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), 3500);
}

// ---------- Laden ----------
// PDF.js: vorhandene Instanz nutzen (z. B. aus viewer-*.js), sonst vom CDN nachladen
const CMP_PDFJS_CDN = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/';
let cmpPdfJsPromise = null;
function cmpPdfLib() {
  return (typeof pdfjsLib !== 'undefined' && pdfjsLib) || window.pdfjsLib || null;
}
function cmpFixWorker(lib) {
  if (!lib?.GlobalWorkerOptions || lib.GlobalWorkerOptions.workerSrc) return;
  const v = lib.version || '3.11.174';
  lib.GlobalWorkerOptions.workerSrc =
    `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${v}/pdf.worker.min.${parseInt(v, 10) >= 4 ? 'mjs' : 'js'}`;
}
function cmpEnsurePdfJs() {
  const have = cmpPdfLib();
  if (have) { cmpFixWorker(have); return Promise.resolve(have); }
  if (!cmpPdfJsPromise) cmpPdfJsPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = CMP_PDFJS_CDN + 'pdf.min.js';
    s.onload = () => {
      const lib = cmpPdfLib();
      if (!lib) { cmpPdfJsPromise = null; reject(new Error('PDF.js geladen, aber pdfjsLib fehlt')); return; }
      if (!lib.GlobalWorkerOptions.workerSrc) lib.GlobalWorkerOptions.workerSrc = CMP_PDFJS_CDN + 'pdf.worker.min.js';
      resolve(lib);
    };
    s.onerror = () => { cmpPdfJsPromise = null; reject(new Error('PDF.js konnte nicht geladen werden (CDN nicht erreichbar)')); };
    document.head.appendChild(s);
  });
  return cmpPdfJsPromise;
}

function cmpFetchPdf(item, onProgress) {
  if (cmpBufCache.has(item.key)) {
    const p = cmpBufCache.get(item.key);
    cmpBufCache.delete(item.key); cmpBufCache.set(item.key, p);      // LRU: nach hinten
    p.then(() => onProgress?.(1), () => {});
    return p;
  }
  const p = cmpDownloadVerified(item, onProgress);
  cmpBufCache.set(item.key, p);
  p.catch(() => cmpBufCache.delete(item.key));
  while (cmpBufCache.size > CMP_BUF_CACHE_MAX) cmpBufCache.delete(cmpBufCache.keys().next().value);
  return p;
}

// Einen Endpunkt abrufen: JSON mit Download-URL (→ zweiter Abruf) oder direkt die Datei
async function cmpFetchVia(url, onProgress) {
  const r = await fetch(url, { headers: { Authorization: 'Bearer ' + accessToken } });
  if (r.status === 401) throw new Error('Token abgelaufen (HTTP 401)');
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const ct = r.headers.get('content-type') || '';
  if (ct.includes('json')) {
    const j = await r.json();
    const u = j.url || j.downloadUrl || j.href;
    if (!u) throw new Error('keine URL in Antwort');
    return cmpDownloadBytes(u, onProgress);
  }
  const b = await r.arrayBuffer();
  onProgress?.(1);
  return b;
}

async function cmpDownloadBytes(url, onProgress) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Datei-Download HTTP ${r.status}`);
  const total = +r.headers.get('content-length') || 0;
  if (!r.body || !total) { const b = await r.arrayBuffer(); onProgress?.(1); return b; }
  const reader = r.body.getReader(), chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); got += value.length;
    onProgress?.(Math.min(got / total, 0.99));
  }
  const out = new Uint8Array(got);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  onProgress?.(1);
  return out.buffer;
}

// Mögliche Wege zu einer bestimmten Version. Der Proxy (core-fs/{versionId}) liefert immer die
// neueste Version. Daher werden Datei-ID + versionId und versionId-basierte TC-Endpunkte probiert.
// Jeder Eintrag: [Muster, URL]  (Muster ohne konkrete IDs → wird für spätere Aufrufe gemerkt)
function cmpCandidates(item, fileIds) {
  const proxy = typeof DL_PROXY_URL !== 'undefined' ? DL_PROXY_URL : 'https://slproxy.schoknechtthomas.workers.dev';
  const base  = typeof DL_TC_BASE  !== 'undefined' ? DL_TC_BASE  : 'https://app21.connect.trimble.com';
  const api   = (typeof tcApiBase !== 'undefined' && tcApiBase) || base + '/tc/api/2.0';
  const v = encodeURIComponent(item.versionId), list = [];
  if (item.ver) {
    // Nur files/fs/* hat CORS-Header; files/{id}/download* wird vom Browser blockiert
    fileIds.forEach(([src, id]) => {
      const f = encodeURIComponent(id);
      list.push([`TC files/fs/{${src}}/downloadurl?versionId`, `${api}/files/fs/${f}/downloadurl?versionId=${v}`]);
      list.push([`Proxy core-fs/{${src}}?versionId`,           `${proxy}/core-fs/${f}/downloadurl?base=${base}&versionId=${v}`]);
    });
    list.push(['TC files/fs/{versionId}/downloadurl', `${api}/files/fs/${v}/downloadurl`]);
    list.push(['Proxy core-fs/{versionId}',           `${proxy}/core-fs/${v}/downloadurl?base=${base}`]);
    return list;
  }
  list.push(['Proxy (Standard)', `${proxy}/core-fs/${encodeURIComponent(item.dlId)}/downloadurl?base=${base}`]);
  return list;
}

let cmpVerWay = null;   // Muster, das zuletzt eine Version korrekt geliefert hat → zuerst probieren

function cmpSameBytes(a, b) {
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  const x = new Uint8Array(a), y = new Uint8Array(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

async function cmpTcJson(path) {
  const api = (typeof tcApiBase !== 'undefined' && tcApiBase) || 'https://app21.connect.trimble.com/tc/api/2.0';
  const r = await fetch(api + path, { headers: { Authorization: 'Bearer ' + accessToken } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

async function cmpDownloadVerified(item, onProgress) {
  if (!item.ver) return cmpFetchVia(cmpCandidates(item, [])[0][1], onProgress);

  // 1) Informationen zur Version sammeln: Versionsliste (wie im Modal) + Metadaten
  let entry = null, meta = null, expected = null;
  try {
    const d = await cmpTcJson(`/files/${encodeURIComponent(item.fileId)}/versions?limit=500`);
    const list = Array.isArray(d) ? d : (d.versions || d.list || d.items || []);
    entry = list.find(x => (x.versionId || x.id) === item.versionId) || null;
  } catch (e) { /* optional */ }
  try { meta = await cmpTcJson(`/files/${encodeURIComponent(item.versionId)}`); } catch (e) { /* optional */ }
  expected = +(entry?.size) || null;

  const ids = [];
  const addId = (src, id) => { if (id && !ids.some(x => x[1] === id)) ids.push([src, id]); };
  addId('tabelle.id', item.fileId);
  addId('versionsliste.id', entry?.id);
  addId('meta.parentId', meta?.parentType === 'FILE' ? meta.parentId : null);
  addId('meta.id', meta?.id);
  addId('meta.fileId', meta?.fileId);

  // 2) Neueste Version als Referenz (meist ohnehin als B geladen → aus dem Cache)
  let latest = null;
  try {
    latest = await cmpFetchPdf({ key: 'v:' + item.latestId, dlId: item.fileId, ver: false, fileId: item.fileId,
                                 versionId: item.latestId, latestId: item.latestId, label: 'neueste' });
  } catch (e) { /* ohne Referenz weiter */ }

  // 3) Wege probieren
  const cands = cmpCandidates(item, ids);
  if (cmpVerWay) cands.sort((a, b) => (b[0] === cmpVerWay) - (a[0] === cmpVerWay));
  const log = [];
  for (const [way, url] of cands) {
    try {
      const buf = await cmpFetchVia(url, onProgress);
      const isPdf = cmpHasPdfMagic(buf);
      const isLatest = cmpSameBytes(buf, latest);
      const sizeOk = !expected || buf.byteLength === expected;
      const ok = isPdf && !isLatest && sizeOk;
      log.push({ Weg: way, Bytes: buf.byteLength, Erwartet: expected ?? '–', PDF: isPdf, 'gleich neueste': isLatest, OK: ok });
      if (ok) {
        cmpVerWay = way;
        console.groupCollapsed(`[S+L Vergleich] ${item.label}: geladen über "${way}"`);
        console.table(log); console.groupEnd();
        return buf;
      }
    } catch (e) {
      log.push({ Weg: way, Fehler: e.message });
    }
  }
  console.group(`[S+L Vergleich] ${item.label}: keine ältere Version gefunden – bitte diese Ausgabe an Claude schicken`);
  console.log('versionId:', item.versionId, '| Datei-ID:', item.fileId, '| aktuelle Version:', item.latestId);
  console.log('Versionslisten-Eintrag:', entry ? JSON.stringify(entry).slice(0, 600) : '–');
  console.log('Metadaten /files/{versionId}:', meta ? JSON.stringify(meta).slice(0, 600) : '–');
  console.table(log);
  console.log('Versuche (zum Kopieren):', JSON.stringify(log));
  console.groupEnd();
  throw new Error('Die ältere Version konnte über keinen bekannten Weg geladen werden.\n'
    + 'Alle Versuche lieferten die neueste Version oder einen Fehler.\nDetails in der Konsole (F12).');
}

function cmpHasPdfMagic(buf) {
  const b = new Uint8Array(buf, 0, Math.min(1024, buf.byteLength));
  for (let i = 0; i < b.length - 3; i++) if (b[i] === 0x25 && b[i + 1] === 0x50 && b[i + 2] === 0x44 && b[i + 3] === 0x46) return true;
  return false;
}

async function cmpLoadDoc(item, role, onProgress) {
  try {
    const buf = await cmpFetchPdf(item, onProgress);
    if (!cmpHasPdfMagic(buf)) {
      cmpBufCache.delete(item.key);
      throw new Error('Antwort ist keine PDF (evtl. Fehlerseite oder abgelaufener Link)');
    }
    // PDF.js übernimmt (detacht) den übergebenen Puffer → Kopie, damit der Cache intakt bleibt
    return await cmpPdfLib().getDocument({ data: new Uint8Array(buf.slice(0)) }).promise;
  } catch (err) {
    let msg = err?.message || String(err);
    if (err?.name === 'PasswordException') msg = 'PDF ist passwortgeschützt';
    else if (err?.name === 'InvalidPDFException') msg = 'PDF ist beschädigt oder ungültig';
    else if (err instanceof TypeError) msg = 'Netzwerkfehler (Proxy nicht erreichbar oder CORS)';
    throw new Error(`Datei ${role} – ${item.label}:\n${msg}`);
  }
}

// ---------- Overlay öffnen / schließen ----------
async function cmpOpen(startPage = 1) {
  if (!compareA || !compareB) return;
  cmpInitOnce();
  const prev = cmp;
  cmpDispose();
  const token = {};
  cmp = {
    token, A: compareA, B: compareB, docA: null, docB: null, page: 1, pages: 0,
    mode: prev?.mode || 'overlay', zoom: 1, fitZoom: 1, fit: true,
    opacity: prev?.opacity ?? 0.4, thr: prev?.thr ?? 48, tol: prev?.tol ?? 1, minSize: prev?.minSize ?? 0.3,
    showDiff: prev?.showDiff ?? true, split: 0.5, pageCache: new Map(), pending: new Map(),
    cur: null, regions: [], pageTok: 0,
    sharpTok: 0, sharpTasks: [], sharpRect: {}, sharpCache: null
  };
  $cmp('cmpNameA').textContent = cmp.A.label; $cmp('cmpNameA').title = cmp.A.path;
  $cmp('cmpNameB').textContent = cmp.B.label; $cmp('cmpNameB').title = cmp.B.path;
  $cmp('cmpSummary').innerHTML = '';
  $cmp('cmpReportList').innerHTML = '';
  $cmp('cmpRegLayer').innerHTML = '';
  $cmp('cmpPageInfo').textContent = '–';
  $cmp('cmpZoomInfo').textContent = '–';
  cmpSyncControls();
  $cmp('cmpOverlay').hidden = false;
  document.body.classList.add('cmp-noscroll');
  cmpSetMode(cmp.mode);
  if (!cmpPdfLib()) {
    cmpLoadingShow('PDF.js wird geladen …', false);
    try { await cmpEnsurePdfJs(); }
    catch (err) { if (cmp?.token === token) cmpLoadingError(err.message); return; }
    if (cmp?.token !== token) return;
  } else cmpFixWorker(cmpPdfLib());
  cmpLoadingShow('PDFs werden geladen …', true);

  const res = await Promise.allSettled([
    cmpLoadDoc(cmp.A, 'A', p => cmpProg('A', p)),
    cmpLoadDoc(cmp.B, 'B', p => cmpProg('B', p))
  ]);
  const stale = !cmp || cmp.token !== token;
  const errors = res.filter(r => r.status === 'rejected').map(r => r.reason?.message || String(r.reason));
  if (stale || errors.length) {
    res.forEach(r => r.status === 'fulfilled' && cmpDestroyDoc(r.value));
    if (!stale) cmpLoadingError(errors.join('\n\n'));
    return;
  }
  cmp.docA = res[0].value;
  cmp.docB = res[1].value;
  cmp.pages = Math.max(cmp.docA.numPages, cmp.docB.numPages);
  cmpCheckIdentical(cmp.A, cmp.B);
  await cmpShowPage(Math.min(Math.max(1, startPage), cmp.pages));
}

// A und B byte-identisch → Hinweis statt still "keine Änderungen"
async function cmpCheckIdentical(A, B) {
  try {
    const [a, b] = await Promise.all([cmpBufCache.get(A.key), cmpBufCache.get(B.key)]);
    if (!a || !b || a.byteLength !== b.byteLength) return;
    const x = new Uint8Array(a), y = new Uint8Array(b);
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return;
    cmpToast(A.ver || B.ver
      ? 'A und B sind identisch – die ältere Version konnte nicht geladen werden (Details: F12-Konsole)'
      : 'A und B sind byte-identisch – keine Unterschiede', 'warn');
  } catch (_) {}
}

function cmpDispose() {
  if (!cmp) return;
  cmpSharpCancel();
  cmpSharpHide();
  cmpDestroyDoc(cmp.docA);
  cmpDestroyDoc(cmp.docB);
  cmp.pageCache.forEach(cmpFreePair);
  document.querySelectorAll('#cmpOverlay canvas.cmp-page').forEach(c => c.remove());
  cmp = null;
}

function cmpDestroyDoc(doc) {   // PDF.js-versionsunabhängig aufräumen
  try { (doc?.loadingTask || doc)?.destroy?.(); } catch (_) {}
}

function cmpClose() {
  cmpDispose();
  $cmp('cmpOverlay').hidden = true;
  document.body.classList.remove('cmp-noscroll');
}

function cmpSwap() {
  if (!compareA || !compareB) return;
  const page = cmp?.page || 1;
  [compareA, compareB] = [compareB, compareA];
  cmpUpdateUI();
  cmpOpen(page);
}

// ---------- Lade-Anzeige ----------
function cmpLoadingShow(text, withBars) {
  const el = $cmp('cmpLoading');
  el.hidden = false; el.classList.remove('err');
  $cmp('cmpLoadText').textContent = text;
  $cmp('cmpLoadBars').hidden = !withBars;
  $cmp('cmpLoadActions').hidden = true;
  if (withBars) { cmpProg('A', 0); cmpProg('B', 0); }
}
function cmpProg(role, p) {
  const pct = Math.round(p * 100);
  $cmp('cmpProg' + role).style.width = pct + '%';
  $cmp('cmpProg' + role + 'Val').textContent = pct + ' %';
}
function cmpLoadingHide() { $cmp('cmpLoading').hidden = true; }
function cmpLoadingError(msg) {
  const el = $cmp('cmpLoading');
  el.hidden = false; el.classList.add('err');
  $cmp('cmpLoadText').textContent = msg;
  $cmp('cmpLoadBars').hidden = true;
  $cmp('cmpLoadActions').hidden = false;
}

// ---------- Seiten ----------
function cmpStep(d) { if (cmp) cmpGoto(cmp.page + d); }
function cmpGoto(n) {
  if (!cmp?.docA) return;
  n = Math.max(1, Math.min(cmp.pages, n));
  if (n === cmp.page && cmp.cur) return;
  cmpShowPage(n);
}

async function cmpShowPage(n) {
  const session = cmp, tok = ++cmp.pageTok;
  cmp.page = n;
  cmpUpdatePageInfo();
  if (!cmp.pageCache.has(n)) cmpLoadingShow(`Seite ${n} wird gerendert …`, false);
  try {
    const e = await cmpGetPair(n);
    if (cmp !== session || tok !== cmp.pageTok) return;
    await new Promise(r => setTimeout(r, 0));          // Ladeanzeige zeichnen lassen
    if (cmp !== session || tok !== cmp.pageTok) return;
    cmp.cur = e;
    cmpAnalyze(e);
    cmpLoadingHide();
    cmpMount();
    cmpPaint();
    if (cmp.fit) cmpFit(); else cmpSetZoom(cmp.zoom, false);
    cmpBuildReport();
  } catch (err) {
    console.error(err);
    if (cmp === session) cmpLoadingError(`Seite ${n} konnte nicht gerendert werden:\n${err?.message || err}`);
  }
}

function cmpUpdatePageInfo() {
  const el = $cmp('cmpPageInfo');
  el.textContent = `${cmp.page} / ${cmp.pages || '–'}`;
  el.title = cmp.docA ? `A: ${cmp.docA.numPages} Seite(n), B: ${cmp.docB.numPages} Seite(n)` : '';
}

function cmpGetPair(n) {
  const c = cmp.pageCache;
  if (c.has(n)) { const e = c.get(n); c.delete(n); c.set(n, e); return Promise.resolve(e); }
  if (cmp.pending.has(n)) return cmp.pending.get(n);
  const session = cmp;
  const p = (async () => {
    const [pA, pB] = await Promise.all([
      n <= session.docA.numPages ? session.docA.getPage(n) : null,
      n <= session.docB.numPages ? session.docB.getPage(n) : null
    ]);
    const vA = pA?.getViewport({ scale: 1 }), vB = pB?.getViewport({ scale: 1 });
    const wPt = Math.max(vA?.width || 0, vB?.width || 0), hPt = Math.max(vA?.height || 0, vB?.height || 0);
    const scale = CMP_RENDER_TARGET / Math.max(wPt, hPt);
    const W = Math.ceil(wPt * scale), H = Math.ceil(hPt * scale);
    const [cA, cB] = await Promise.all([cmpRenderPage(pA, scale, W, H), cmpRenderPage(pB, scale, W, H)]);
    const e = {
      n, W, H, scale, cA, cB, pA, pB, lumA: cmpLuma(cA), lumB: cmpLuma(cB), minCache: {},
      missingA: !pA, missingB: !pB,
      sizeDiffers: !!(vA && vB && (Math.abs(vA.width - vB.width) > 2 || Math.abs(vA.height - vB.height) > 2)),
      tintA: null, diffCanvas: null, stats: null, analyzedKey: ''
    };
    e.tintA = cmpTint(e.lumA, W, H, CMP_TINT_A);
    return e;
  })();
  session.pending.set(n, p);
  return p.then(e => {
    session.pending.delete(n);
    if (cmp !== session) { cmpFreePair(e); throw new Error('Vergleich wurde geschlossen'); }
    c.set(n, e);
    for (const [k, old] of c) {                         // LRU-Verdrängung, aktuelle Seite bleibt
      if (c.size <= CMP_PAGE_CACHE_MAX) break;
      if (k === n || old === cmp.cur) continue;
      cmpFreePair(old); c.delete(k);
    }
    return e;
  }, err => { session.pending.delete(n); throw err; });
}

// Rendern auf ein losgelöstes <canvas> (wirkt wie OffscreenCanvas, ist aber mit allen PDF.js-Versionen kompatibel)
async function cmpRenderPage(page, scale, W, H) {
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  c.className = 'cmp-layer cmp-page';
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, W, H);
  if (page) {
    await page.render({ canvasContext: ctx, viewport: page.getViewport({ scale }) }).promise;
    page.cleanup();
  }
  return c;
}

function cmpFreePair(e) {
  if (!e) return;
  [e.cA, e.cB, e.tintA, e.diffCanvas].forEach(c => { if (c) { c.remove(); c.width = c.height = 0; } });
  e.lumA = e.lumB = null; e.minCache = {};
}

// ---------- Pixel-Analyse ----------
function cmpLuma(c) {
  const d = c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, c.width, c.height).data;
  const L = new Uint8Array(c.width * c.height);
  for (let i = 0, j = 0; j < L.length; i += 4, j++) L[j] = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
  return L;
}

// Dunkle Pixel (Linien/Text) einfärben, weiß → transparent
function cmpTint(L, W, H, [r, g, b]) {
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(W, H), d = img.data;
  for (let j = 0, i = 0; j < L.length; j++, i += 4) {
    const ink = 255 - L[j];
    if (ink < 8) continue;
    d[i] = r; d[i + 1] = g; d[i + 2] = b; d[i + 3] = ink;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

// Minimum-Filter (dunkelster Pixel im Umkreis r) – separierbar, für Verschiebungstoleranz
function cmpMinFilter(L, W, H, r) {
  if (r <= 0) return L;
  const tmp = new Uint8Array(L.length), out = new Uint8Array(L.length);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      let m = 255;
      const x1 = Math.min(W - 1, x + r);
      for (let k = Math.max(0, x - r); k <= x1; k++) { const v = L[row + k]; if (v < m) m = v; }
      tmp[row + x] = m;
    }
  }
  out.fill(255);
  for (let y = 0; y < H; y++) {
    const row = y * W, y1 = Math.min(H - 1, y + r);
    for (let k = Math.max(0, y - r); k <= y1; k++) {
      const rk = k * W;
      for (let x = 0; x < W; x++) { const v = tmp[rk + x]; if (v < out[row + x]) out[row + x] = v; }
    }
  }
  return out;
}
function cmpMin(e, which, r) {
  const k = which + r;
  if (!e.minCache[k]) e.minCache[k] = cmpMinFilter(which === 'A' ? e.lumA : e.lumB, e.W, e.H, r);
  return e.minCache[k];
}

// Differenz: "neu" = in B dunkler als alles in A im Umkreis tol, "entfernt" umgekehrt
function cmpDiffStats(lumA, lumB, minA, minB, W, H, thr, G, img, mask) {
  const add = new Uint32Array(G * G), rem = new Uint32Array(G * G);
  const gx = new Uint16Array(W);
  for (let x = 0; x < W; x++) gx[x] = Math.min(G - 1, Math.floor(x * G / W));
  const d = img ? img.data : null;
  const [r, g, b, a] = CMP_DIFF_RGBA;
  for (let y = 0, j = 0; y < H; y++) {
    const rowG = Math.min(G - 1, Math.floor(y * G / H)) * G;
    for (let x = 0; x < W; x++, j++) {
      let hit = false;
      if (minA[j] - lumB[j] > thr)      { add[rowG + gx[x]]++; hit = true; if (mask) mask[j] = 1; }
      else if (minB[j] - lumA[j] > thr) { rem[rowG + gx[x]]++; hit = true; if (mask) mask[j] = 2; }
      if (hit && d) { const i = j << 2; d[i] = r; d[i + 1] = g; d[i + 2] = b; d[i + 3] = a; }
    }
  }
  return { add, rem, G, cellPx: (W / G) * (H / G) };
}

// Bitmaske um 1 px erweitern (OR über 3×3)
function cmpDilate(m, W, H) {
  const t = new Uint8Array(m.length), o = new Uint8Array(m.length);
  for (let y = 0; y < H; y++) {
    const r = y * W;
    for (let x = 0; x < W; x++) t[r + x] = m[r + x] | (x > 0 ? m[r + x - 1] : 0) | (x < W - 1 ? m[r + x + 1] : 0);
  }
  for (let y = 0; y < H; y++) {
    const r = y * W, up = y > 0 ? r - W : r, dn = y < H - 1 ? r + W : r;
    for (let x = 0; x < W; x++) o[r + x] = t[r + x] | t[up + x] | t[dn + x];
  }
  return o;
}

function cmpAnalyze(e) {
  const key = `${cmp.thr}|${cmp.tol}`;
  if (e.analyzedKey === key) return;
  const { W, H } = e;
  if (!e.diffCanvas) { e.diffCanvas = document.createElement('canvas'); e.diffCanvas.width = W; e.diffCanvas.height = H; }
  const ctx = e.diffCanvas.getContext('2d');
  const img = ctx.createImageData(W, H);
  const mask = new Uint8Array(W * H);
  e.stats = cmpDiffStats(e.lumA, e.lumB, cmpMin(e, 'A', cmp.tol), cmpMin(e, 'B', cmp.tol), W, H, cmp.thr, CMP_GRID, img, mask);
  ctx.putImageData(img, 0, 0);
  e.maskD = cmpDilate(mask, W, H);          // für die scharfe Darstellung: Differenz ±1 px
  e.analyzedKey = key;
}

// Signifikante Rasterfelder zu zusammenhängenden Bereichen (8er-Nachbarschaft) gruppieren
function cmpRegions(stats, minPct, W, H) {
  const { add, rem, G, cellPx } = stats;
  const N = G * G, sig = new Uint8Array(N), seen = new Uint8Array(N), out = [];
  for (let i = 0; i < N; i++) { const s = add[i] + rem[i]; if (s > 0 && s / cellPx * 100 >= minPct) sig[i] = 1; }
  const cw = W / G, ch = H / G;
  for (let s = 0; s < N; s++) {
    if (!sig[s] || seen[s]) continue;
    const stack = [s];
    seen[s] = 1;
    let x0 = G, y0 = G, x1 = -1, y1 = -1, a = 0, rm = 0, cells = 0;
    while (stack.length) {
      const i = stack.pop(), cx = i % G, cy = (i / G) | 0;
      cells++; a += add[i]; rm += rem[i];
      if (cx < x0) x0 = cx; if (cx > x1) x1 = cx; if (cy < y0) y0 = cy; if (cy > y1) y1 = cy;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = cx + dx, ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= G || ny >= G) continue;
        const k = ny * G + nx;
        if (sig[k] && !seen[k]) { seen[k] = 1; stack.push(k); }
      }
    }
    const reg = { x: x0 * cw, y: y0 * ch, w: (x1 - x0 + 1) * cw, h: (y1 - y0 + 1) * ch,
                  cells, add: a, rem: rm, px: a + rm, intensity: (a + rm) / (cells * cellPx) };
    reg.loc = cmpLocLabel((reg.x + reg.w / 2) / W, (reg.y + reg.h / 2) / H);
    reg.type = a > rm * 3 ? 'add' : rm > a * 3 ? 'rem' : 'mod';
    out.push(reg);
  }
  return out.sort((p, q) => q.px - p.px);
}
function cmpLocLabel(fx, fy) {
  const v = fy < 1 / 3 ? 'oben' : fy > 2 / 3 ? 'unten' : 'Mitte';
  const h = fx < 1 / 3 ? 'links' : fx > 2 / 3 ? 'rechts' : 'Mitte';
  return v === 'Mitte' && h === 'Mitte' ? 'Mitte' : `${v} ${h}`;
}

// ---------- Darstellung ----------
// Mittelpunkt des sichtbaren Ausschnitts in Seitenkoordinaten (Analyse-px)
function cmpViewCenter() {
  const p = cmpScrollers()[0], st = p?.querySelector('.cmp-stage');
  if (!st || !p.clientWidth) return null;
  return [(p.scrollLeft + p.clientWidth / 2 - st.offsetLeft) / cmp.zoom,
          (p.scrollTop + p.clientHeight / 2 - st.offsetTop) / cmp.zoom];
}
function cmpScrollToCenter(c) {
  if (!c) return;
  cmp.syncHold = Date.now() + 200;                     // Scroll-Sync nicht dazwischenfunken lassen
  cmpScrollers().forEach(p => {
    const st = p.querySelector('.cmp-stage');
    p.scrollLeft = st.offsetLeft + c[0] * cmp.zoom - p.clientWidth / 2;
    p.scrollTop  = st.offsetTop  + c[1] * cmp.zoom - p.clientHeight / 2;
  });
}

function cmpSetMode(mode) {
  if (!cmp) return;
  // Ausschnitt der bisherigen Ansicht merken, bevor deren Fenster ausgeblendet wird
  const center = cmp.cur && !cmp.fit && mode !== cmp.mode ? cmpViewCenter() : null;
  cmp.mode = mode;
  document.querySelectorAll('#cmpOverlay .cmp-tab').forEach(t => {
    t.classList.toggle('active', t.dataset.mode === mode);
    t.setAttribute('aria-selected', t.dataset.mode === mode);
  });
  ['overlay', 'slider', 'side'].forEach(m => $cmp('cmpPane_' + m).classList.toggle('active', m === mode));
  document.querySelectorAll('#cmpOverlay [data-modes]').forEach(el => { el.hidden = !el.dataset.modes.split(' ').includes(mode); });
  if (!cmp.cur) return;
  cmpMount();
  cmpPaint();
  if (cmp.fit) { cmpFit(); return; }
  cmpSetZoom(cmp.zoom, false);
  cmpScrollToCenter(center);                           // gleiche Stelle im neuen Modus
  if (mode === 'slider' && center) {                   // Teiler außerhalb des Ausschnitts → in die Mitte holen
    const p = $cmp('cmpPane_slider'), st = $cmp('cmpSliderStage');
    const x = cmp.split * cmp.cur.W * cmp.zoom + st.offsetLeft;
    if (x < p.scrollLeft || x > p.scrollLeft + p.clientWidth) cmp.split = Math.max(0, Math.min(1, center[0] / cmp.cur.W));
    cmpApplySplit();
  }
  cmpSharpSoon();
}

// Gecachte Seiten-Canvases in den aktiven Modus einhängen (kein Kopieren nötig)
function cmpMount() {
  const e = cmp.cur;
  document.querySelectorAll('#cmpOverlay canvas.cmp-page').forEach(c => { if (c !== e.cA && c !== e.cB) c.remove(); });
  e.cA.style.clipPath = '';
  if (cmp.mode === 'slider') {
    const st = $cmp('cmpSliderStage');
    st.insertBefore(e.cB, st.firstChild);
    st.insertBefore(e.cA, e.cB.nextSibling);
  } else if (cmp.mode === 'side') {
    const a = $cmp('cmpSideStageA'), b = $cmp('cmpSideStageB');
    a.insertBefore(e.cA, a.firstChild);
    b.insertBefore(e.cB, b.firstChild);
  }
}

function cmpPaint() {
  const e = cmp?.cur;
  if (!e) return;
  if (cmp.mode === 'overlay') {
    const c = $cmp('cmpCanvasOverlay');
    if (c.width !== e.W || c.height !== e.H) { c.width = e.W; c.height = e.H; }
    const ctx = c.getContext('2d');
    ctx.globalAlpha = 1;
    ctx.drawImage(e.cB, 0, 0);
    ctx.globalAlpha = cmp.opacity;
    ctx.drawImage(e.tintA, 0, 0);
    ctx.globalAlpha = 1;
    if (cmp.showDiff && e.diffCanvas) ctx.drawImage(e.diffCanvas, 0, 0);
    cmpSharpRecompose();                       // Deckkraft/Schwellwert: scharfen Ausschnitt neu mischen
  } else if (cmp.mode === 'slider') {
    cmpApplySplit();
  }
}
let cmpPaintRaf = 0;
function cmpPaintSoon() { cancelAnimationFrame(cmpPaintRaf); cmpPaintRaf = requestAnimationFrame(cmpPaint); }

function cmpApplySplit() {
  const e = cmp?.cur;
  if (!e) return;
  const s = cmp.split * 100;
  if (cmp.mode === 'slider') e.cA.style.clipPath = `inset(0 ${100 - s}% 0 0)`;
  $cmp('cmpDivider').style.left = s + '%';
  const sa = $cmp('cmpSharpSA'), r = cmp.sharpRect?.slider;
  if (sa && r) {                               // Clip des scharfen Ausschnitts in Stage-Pixeln
    const splitX = cmp.split * e.W * cmp.zoom;
    sa.style.clipPath = `inset(0 ${Math.min(r.w, Math.max(0, r.x + r.w - splitX))}px 0 0)`;
  }
}

function cmpScrollers() {
  if (cmp.mode === 'side') return [$cmp('cmpSideA'), $cmp('cmpSideB')];
  return [$cmp(cmp.mode === 'slider' ? 'cmpPane_slider' : 'cmpPane_overlay')];
}

function cmpSetZoom(z, keepCenter = true, fromFit = false) {
  const e = cmp?.cur;
  if (!e) return;
  const scs = cmpScrollers();
  const centers = keepCenter ? scs.map(p => {
    const st = p.querySelector('.cmp-stage');
    return [(p.scrollLeft + p.clientWidth / 2 - st.offsetLeft) / cmp.zoom, (p.scrollTop + p.clientHeight / 2 - st.offsetTop) / cmp.zoom];
  }) : null;
  cmp.zoom = Math.max(Math.min(cmp.fitZoom * 0.5, CMP_MAX_ZOOM), Math.min(z, CMP_MAX_ZOOM));
  if (!fromFit) cmp.fit = false;
  const w = Math.round(e.W * cmp.zoom) + 'px', h = Math.round(e.H * cmp.zoom) + 'px';
  document.querySelectorAll('#cmpOverlay .cmp-stage').forEach(st => { st.style.width = w; st.style.height = h; });
  if (centers) scs.forEach((p, i) => {
    const st = p.querySelector('.cmp-stage');
    p.scrollLeft = st.offsetLeft + centers[i][0] * cmp.zoom - p.clientWidth / 2;
    p.scrollTop  = st.offsetTop  + centers[i][1] * cmp.zoom - p.clientHeight / 2;
  });
  $cmp('cmpZoomInfo').textContent = Math.round(cmp.zoom * e.scale * 100) + ' %';
  cmpSharpHide();
  cmpSharpSoon();
}
function cmpZoomBy(f) { if (cmp?.cur) cmpSetZoom(cmp.zoom * f); }
function cmpFit() {
  const e = cmp?.cur;
  if (!e) return;
  const p = cmpScrollers()[0];
  cmp.fitZoom = Math.max(0.01, Math.min((p.clientWidth - 32) / e.W, (p.clientHeight - 32) / e.H));
  cmp.fit = true;
  cmpSetZoom(cmp.fitZoom, false, true);
  cmpScrollers().forEach(s => s.scrollTo(0, 0));
}

// ---------- Scharfe Darstellung ----------
// Der Grund-Canvas (Analyseauflösung) wird per CSS skaliert und wirkt pixelig. Deshalb wird
// nach jedem Zoom/Scroll der sichtbare Ausschnitt in Bildschirmauflösung aus den Vektordaten
// neu gerendert und darübergelegt – so scharf wie im PDF-Viewer.
let cmpSharpTimer = 0;
function cmpSharpSoon(delay = CMP_SHARP_DELAY) {
  clearTimeout(cmpSharpTimer);
  cmpSharpTimer = setTimeout(() => { cmpSharpRender().catch(() => {}); }, delay);
}
function cmpSharpHide() {
  document.querySelectorAll('#cmpOverlay .cmp-sharp').forEach(c => { c.style.display = 'none'; });
  if (cmp) { cmp.sharpCache = null; cmp.sharpRect = {}; }
}
function cmpSharpCancel() {
  if (!cmp) return;
  cmp.sharpTok++;
  cmp.sharpTasks.forEach(t => { try { t.cancel(); } catch (_) {} });
  cmp.sharpTasks = [];
}

// Sichtbarer Bereich der Stage in Stage-CSS-Pixeln
function cmpVisRect(p, e) {
  const st = p.querySelector('.cmp-stage'), z = cmp.zoom;
  const x0 = Math.max(0, p.scrollLeft - st.offsetLeft), y0 = Math.max(0, p.scrollTop - st.offsetTop);
  const x1 = Math.min(e.W * z, p.scrollLeft + p.clientWidth - st.offsetLeft);
  const y1 = Math.min(e.H * z, p.scrollTop + p.clientHeight - st.offsetTop);
  if (x1 <= x0 || y1 <= y0) return null;
  return { x: Math.floor(x0), y: Math.floor(y0), w: Math.ceil(x1 - x0), h: Math.ceil(y1 - y0) };
}

async function cmpRenderRegion(page, e, r, dpr, tok) {
  const c = document.createElement('canvas');
  c.width = Math.ceil(r.w * dpr); c.height = Math.ceil(r.h * dpr);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  if (page) {
    const vp = page.getViewport({ scale: e.scale * cmp.zoom * dpr, offsetX: -r.x * dpr, offsetY: -r.y * dpr });
    const task = page.render({ canvasContext: ctx, viewport: vp });
    cmp.sharpTasks.push(task);
    await task.promise;
  }
  if (!cmp || tok !== cmp.sharpTok) throw new Error('veraltet');
  return c;
}

function cmpPlace(canvas, r, src) {
  canvas.width = src.width; canvas.height = src.height;
  canvas.getContext('2d').drawImage(src, 0, 0);
  Object.assign(canvas.style, { left: r.x + 'px', top: r.y + 'px', width: r.w + 'px', height: r.h + 'px', display: 'block' });
}

async function cmpSharpRender() {
  const e = cmp?.cur;
  if (!e || !e.pA && !e.pB) return;
  cmpSharpCancel();
  const tok = cmp.sharpTok, dpr = Math.min(3, window.devicePixelRatio || 1), mode = cmp.mode;
  if (mode === 'side') {
    const rA = cmpVisRect($cmp('cmpSideA'), e), rB = cmpVisRect($cmp('cmpSideB'), e);
    const [cA, cB] = await Promise.all([rA && cmpRenderRegion(e.pA, e, rA, dpr, tok), rB && cmpRenderRegion(e.pB, e, rB, dpr, tok)]);
    if (cA) cmpPlace($cmp('cmpSharpA'), rA, cA);
    if (cB) cmpPlace($cmp('cmpSharpB'), rB, cB);
    return;
  }
  const r = cmpVisRect($cmp(mode === 'slider' ? 'cmpPane_slider' : 'cmpPane_overlay'), e);
  if (!r) return;
  const [cA, cB] = await Promise.all([cmpRenderRegion(e.pA, e, r, dpr, tok), cmpRenderRegion(e.pB, e, r, dpr, tok)]);
  if (mode === 'slider') {
    cmp.sharpRect.slider = r;
    cmpPlace($cmp('cmpSharpSB'), r, cB);
    cmpPlace($cmp('cmpSharpSA'), r, cA);
    cmpApplySplit();
  } else {
    cmp.sharpCache = { e, r, dpr, zoom: cmp.zoom, cA, cB };
    cmpSharpRecompose();
  }
}

// Überlagerung im scharfen Ausschnitt: B normal, A blau mit Deckkraft, Differenz rot auf den echten Linien
function cmpSharpRecompose() {
  const sc = cmp?.sharpCache;
  if (!sc || sc.e !== cmp.cur || sc.zoom !== cmp.zoom || cmp.mode !== 'overlay') return;
  const { e, r, dpr, cA, cB } = sc, w = cB.width, h = cB.height;
  const out = cB.getContext('2d').getImageData(0, 0, w, h), b = out.data;
  const src = new Uint8ClampedArray(b);                       // Original B unverändert halten
  const a = cA.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
  const op = cmp.opacity, [tr, tg, tb] = CMP_TINT_A, [rr, rg, rb, ra] = CMP_DIFF_RGBA, rf = ra / 255;
  const mask = cmp.showDiff ? e.maskD : null;
  const k = 1 / (cmp.zoom * dpr);                             // Geräte-px → Analyse-px
  const col = new Int32Array(w);
  for (let x = 0; x < w; x++) col[x] = Math.min(e.W - 1, Math.floor((r.x * dpr + x + 0.5) * k));
  for (let y = 0; y < h; y++) {
    const row = Math.min(e.H - 1, Math.floor((r.y * dpr + y + 0.5) * k)) * e.W;
    for (let x = 0, i = y * w * 4; x < w; x++, i += 4) {
      let R = src[i], G = src[i + 1], B = src[i + 2];
      const la = (a[i] * 77 + a[i + 1] * 150 + a[i + 2] * 29) >> 8;
      const ink = (255 - la) / 255 * op;
      if (ink > 0.01) { R += (tr - R) * ink; G += (tg - G) * ink; B += (tb - B) * ink; }
      if (mask) {
        const m = mask[row + col[x]];
        if (m) {
          const lb = (src[i] * 77 + src[i + 1] * 150 + src[i + 2] * 29) >> 8;
          if (((m & 1) && lb < 200) || ((m & 2) && la < 200)) { R += (rr - R) * rf; G += (rg - G) * rf; B += (rb - B) * rf; }
        }
      }
      b[i] = R; b[i + 1] = G; b[i + 2] = B; b[i + 3] = 255;
    }
  }
  const c = $cmp('cmpSharpO');
  c.width = w; c.height = h;
  c.getContext('2d').putImageData(out, 0, 0);
  Object.assign(c.style, { left: r.x + 'px', top: r.y + 'px', width: r.w + 'px', height: r.h + 'px', display: 'block' });
}

// A oder B im eingebauten PDF-Viewer des Browsers öffnen (neuer Tab)
async function cmpOpenNative(role) {
  const item = role === 'A' ? cmp?.A : cmp?.B;
  const p = item && cmpBufCache.get(item.key);
  if (!p) return;
  const win = window.open('', '_blank');                      // sofort öffnen (Popup-Blocker)
  try {
    const url = URL.createObjectURL(new Blob([await p], { type: 'application/pdf' }));
    if (win) win.location.href = url; else window.open(url, '_blank');
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (err) { win?.close(); cmpToast('PDF konnte nicht geöffnet werden', 'err'); }
}

// ---------- Bericht ----------
function cmpBuildReport() {
  const e = cmp?.cur;
  if (!e?.stats) return;
  const regs = cmp.regions = cmpRegions(e.stats, cmp.minSize, e.W, e.H);
  let totAdd = 0, totRem = 0;
  for (let i = 0; i < e.stats.add.length; i++) { totAdd += e.stats.add[i]; totRem += e.stats.rem[i]; }
  const notes = [];
  if (e.missingA) notes.push('Seite fehlt in A – gesamte Seite gilt als neu.');
  if (e.missingB) notes.push('Seite fehlt in B – gesamte Seite gilt als entfernt.');
  if (e.sizeDiffers) notes.push('Seitenformate von A und B unterscheiden sich – Ausrichtung oben links.');
  $cmp('cmpSummary').innerHTML =
    `<div><b>${regs.length}</b> Änderungsbereich${regs.length === 1 ? '' : 'e'} auf Seite ${e.n}</div>`
    + `<div class="cmp-muted">${cmpFmt(totAdd)} px neu · ${cmpFmt(totRem)} px entfernt</div>`
    + notes.map(t => `<div class="cmp-note">⚠ ${cmpEsc(t)}</div>`).join('');

  const maxPx = regs.reduce((m, r) => Math.max(m, r.px), 1);
  const TYPE = { add: 'hinzugefügt', rem: 'entfernt', mod: 'geändert' };
  $cmp('cmpReportList').innerHTML = regs.length ? regs.map((r, i) => {
    const lvl = r.intensity >= 0.08 ? 'stark' : r.intensity >= 0.02 ? 'mittel' : 'gering';
    return `<li><button type="button" class="cmp-rep-item" onclick="cmpFocusRegion(${i})">`
      + `<span class="cmp-rep-no">${i + 1}</span><span class="cmp-rep-loc">${r.loc}</span>`
      + `<span class="cmp-rep-type t-${r.type}">${TYPE[r.type]}</span>`
      + `<span class="cmp-rep-meta"><span class="cmp-rep-bar"><i style="width:${Math.max(3, r.px / maxPx * 100).toFixed(1)}%"></i></span>`
      + `${lvl} · ${(r.intensity * 100).toFixed(1).replace('.', ',')} % · ${r.cells} Feld${r.cells === 1 ? '' : 'er'}</span>`
      + `</button></li>`;
  }).join('') : '<li class="cmp-rep-empty">Keine Änderungen über der Mindestgröße.</li>';

  $cmp('cmpRegLayer').innerHTML = regs.map((r, i) =>
    `<div class="cmp-regbox" style="${cmpPctRect(r, e)}"><span>${i + 1}</span></div>`).join('');
  document.querySelectorAll('#cmpOverlay .cmp-hl').forEach(h => { h.hidden = true; });
}
function cmpPctRect(r, e) {
  return `left:${r.x / e.W * 100}%;top:${r.y / e.H * 100}%;width:${r.w / e.W * 100}%;height:${r.h / e.H * 100}%`;
}

function cmpFocusRegion(i) {
  const r = cmp?.regions[i], e = cmp?.cur;
  if (!r || !e) return;
  document.querySelectorAll('#cmpReportList .cmp-rep-item').forEach((b, k) => b.classList.toggle('active', k === i));
  document.querySelectorAll('#cmpOverlay .cmp-hl').forEach(h => {
    h.style.cssText = cmpPctRect(r, e);
    h.hidden = false;
    h.classList.remove('pulse'); void h.offsetWidth; h.classList.add('pulse');
  });
  const scs = cmpScrollers(), p0 = scs[0];
  const z = Math.min(p0.clientWidth * 0.6 / r.w, p0.clientHeight * 0.6 / r.h);
  cmpSetZoom(Math.max(cmp.fitZoom, Math.min(z, CMP_MAX_ZOOM)), false);
  cmp.syncHold = Date.now() + 700;                     // Scroll-Sync kurz aussetzen
  scs.forEach(p => {
    const st = p.querySelector('.cmp-stage');
    p.scrollTo({ left: st.offsetLeft + (r.x + r.w / 2) * cmp.zoom - p.clientWidth / 2,
                 top:  st.offsetTop  + (r.y + r.h / 2) * cmp.zoom - p.clientHeight / 2, behavior: 'smooth' });
  });
}

// ---------- Steuerelemente ----------
function cmpSyncControls() {
  $cmp('cmpOpacity').value = Math.round(cmp.opacity * 100);
  $cmp('cmpThr').value = cmp.thr;
  $cmp('cmpTol').value = cmp.tol;
  $cmp('cmpMinSize').value = Math.round(cmp.minSize * 100);
  $cmp('cmpShowDiff').checked = cmp.showDiff;
  cmpCtrlLabels();
}
function cmpCtrlLabels() {
  $cmp('cmpOpacityVal').textContent = Math.round(cmp.opacity * 100) + ' %';
  $cmp('cmpThrVal').textContent = cmp.thr;
  $cmp('cmpTolVal').textContent = cmp.tol + ' px';
  $cmp('cmpMinSizeVal').textContent = cmp.minSize.toFixed(2).replace('.', ',') + ' %';
}
let cmpReTimer = 0;
function cmpReanalyze() {
  clearTimeout(cmpReTimer);
  cmpReTimer = setTimeout(() => {
    if (!cmp?.cur) return;
    cmpAnalyze(cmp.cur); cmpPaint(); cmpBuildReport();
  }, 120);
}

let cmpInited = false;
function cmpInitOnce() {
  if (cmpInited) return;
  cmpInited = true;
  const on = (id, ev, fn) => $cmp(id).addEventListener(ev, e => { if (cmp) fn(e); });
  on('cmpOpacity', 'input', ev => { cmp.opacity = ev.target.value / 100; cmpCtrlLabels(); cmpPaintSoon(); });
  on('cmpThr', 'input', ev => { cmp.thr = +ev.target.value; cmpCtrlLabels(); cmpReanalyze(); });
  on('cmpTol', 'input', ev => { cmp.tol = +ev.target.value; cmpCtrlLabels(); cmpReanalyze(); });
  on('cmpMinSize', 'input', ev => { cmp.minSize = ev.target.value / 100; cmpCtrlLabels(); cmpBuildReport(); });
  on('cmpShowDiff', 'change', ev => { cmp.showDiff = ev.target.checked; cmpPaint(); });

  // Strg + Mausrad = Zoom
  $cmp('cmpView').addEventListener('wheel', ev => {
    if (!ev.ctrlKey || !cmp?.cur) return;
    ev.preventDefault();
    cmpZoomBy(ev.deltaY < 0 ? 1.15 : 1 / 1.15);
  }, { passive: false });

  // Schieberegler ziehen
  const st = $cmp('cmpSliderStage');
  let drag = false;
  const setSplit = ev => {
    const r = st.getBoundingClientRect();
    cmp.split = Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width));
    cmpApplySplit();
  };
  st.addEventListener('pointerdown', ev => {
    if (!cmp?.cur || ev.button !== 0) return;
    drag = true; st.setPointerCapture(ev.pointerId); setSplit(ev); ev.preventDefault();
  });
  st.addEventListener('pointermove', ev => { if (drag && cmp) setSplit(ev); });
  st.addEventListener('pointerup', () => { drag = false; });
  st.addEventListener('pointercancel', () => { drag = false; });

  // Nebeneinander: synchron scrollen
  const a = $cmp('cmpSideA'), b = $cmp('cmpSideB');
  let lock = null, raf = 0;
  const sync = (src, dst) => () => {
    if (!cmp || (lock && lock !== src) || Date.now() < (cmp.syncHold || 0)) return;
    lock = src;
    dst.scrollLeft = src.scrollLeft; dst.scrollTop = src.scrollTop;
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => { lock = null; });
  };
  a.addEventListener('scroll', sync(a, b));
  b.addEventListener('scroll', sync(b, a));
  ['cmpPane_overlay', 'cmpPane_slider', 'cmpSideA', 'cmpSideB'].forEach(id =>
    $cmp(id).addEventListener('scroll', () => cmpSharpSoon(), { passive: true }));

  window.addEventListener('resize', () => { if (cmp?.cur && cmp.fit) cmpFit(); });

  // Tastatur (Capture-Phase, damit Esc nicht zusätzlich das Versions-Modal schließt)
  document.addEventListener('keydown', ev => {
    if (!cmp || $cmp('cmpOverlay').hidden) return;
    if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); cmpClose(); return; }
    if (ev.target.matches?.('input, select, textarea') || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    switch (ev.key) {
      case 'ArrowRight': case 'PageDown': cmpStep(1); break;
      case 'ArrowLeft':  case 'PageUp':   cmpStep(-1); break;
      case '+': case '=': cmpZoomBy(1.25); break;
      case '-':           cmpZoomBy(1 / 1.25); break;
      case '0':           cmpFit(); break;
      case '1': cmpSetMode('overlay'); break;
      case '2': cmpSetMode('slider'); break;
      case '3': cmpSetMode('side'); break;
      default: return;
    }
    ev.preventDefault(); ev.stopPropagation();
  }, true);
}


// ---------- Einhängen in die index.html ----------
const CMP_CSS = `/* ===================== S+L Explorer · PDF-Vergleich ===================== */
/* Zeilen-Button */
.cmp-btn{position:relative;display:inline-flex;align-items:center;justify-content:center;padding:3px 5px;flex-shrink:0;
  border:1px solid var(--border,#3a3f47);border-radius:4px;background:none;color:var(--muted,#8b93a1);cursor:pointer;
  vertical-align:middle;transition:all .15s}
.cmp-btn svg{display:block;width:14px;height:14px}
.version-table .cmp-btn{padding:2px 6px}
.cmp-btn:hover{color:var(--accent,#06b6d4);border-color:var(--accent,#06b6d4);background:var(--row-hover,transparent)}
.cmp-btn .cmp-badge{position:absolute;top:-7px;right:-7px;min-width:15px;height:15px;padding:0 3px;border-radius:8px;
  font:700 10px/15px var(--font-ui,system-ui,sans-serif);color:#fff;display:none}
.cmp-btn.cmp-on .cmp-badge{display:block}
.cmp-btn.cmp-a{background:rgba(37,99,235,.18);border-color:#2563eb;color:#60a5fa}
.cmp-btn.cmp-a .cmp-badge{background:#2563eb}
.cmp-btn.cmp-b{background:rgba(245,158,11,.18);border-color:#f59e0b;color:#fbbf24}
.cmp-btn.cmp-b .cmp-badge{background:#f59e0b}

/* Toolbar */
.cmp-start{display:inline-flex;align-items:center;gap:6px;padding:6px 14px;border:0;border-radius:6px;background:var(--accent,#06b6d4);color:#001a24;
  font:600 13px var(--font-ui,system-ui,sans-serif);cursor:pointer;animation:cmpPulse 1.6s ease-out 2}
.cmp-start:hover{filter:brightness(1.12)}
.cmp-start[hidden],.cmp-chip[hidden]{display:none!important}
#cmpStartBtnModal{padding:4px 12px;font-size:12px;animation:none}
@keyframes cmpPulse{0%{box-shadow:0 0 0 0 rgba(0,194,255,.6)}100%{box-shadow:0 0 0 10px rgba(0,194,255,0)}}
.cmp-chip{display:inline-flex;align-items:center;gap:5px;max-width:460px;padding:3px 4px 3px 6px;border:1px solid var(--border,#3a3f47);
  border-radius:14px;font:12px var(--font-ui,system-ui,sans-serif);color:var(--muted,#8b93a1);white-space:nowrap;overflow:hidden}
.cmp-chip i{opacity:.7}
.cmp-chip button{border:0;background:none;color:inherit;cursor:pointer;padding:0 4px;font-size:12px}
.cmp-chip button:hover{color:var(--accent,#06b6d4)}
.cmp-tag{display:inline-block;flex:none;min-width:16px;padding:0 4px;border-radius:4px;font:700 10px/16px var(--font-ui,system-ui,sans-serif);
  text-align:center;color:#fff}
.cmp-tag.a{background:#2563eb}.cmp-tag.b{background:#f59e0b}

/* Overlay */
body.cmp-noscroll{overflow:hidden}
.cmp-overlay{position:fixed;inset:0;z-index:10050;background:rgba(0,0,0,.6);display:flex;padding:12px}
.cmp-overlay[hidden],#cmpOverlay [hidden]{display:none!important}
.cmp-dialog{flex:1;display:flex;flex-direction:column;min-width:0;min-height:0;background:var(--surface,#1b1f24);
  border:1px solid var(--border,#3a3f47);border-radius:10px;overflow:hidden;font-family:var(--font-ui,system-ui,sans-serif);
  color:var(--text,#e6e8eb);box-shadow:0 20px 60px rgba(0,0,0,.5);user-select:none}
.cmp-head{display:flex;align-items:center;gap:12px;padding:8px 12px;border-bottom:1px solid var(--border,#3a3f47)}
.cmp-title{flex:1;min-width:0;display:flex;align-items:center;gap:6px;font-size:13px;white-space:nowrap}
.cmp-name{min-width:0;overflow:hidden;text-overflow:ellipsis}
.cmp-swap{flex:none;border:1px solid var(--border,#3a3f47);border-radius:5px;background:transparent;color:var(--muted,#8b93a1);
  cursor:pointer;padding:1px 7px;margin:0 4px}
.cmp-swap:hover{color:var(--accent,#06b6d4);border-color:var(--accent,#06b6d4)}
.cmp-tabs{display:flex;flex:none;border:1px solid var(--border,#3a3f47);border-radius:7px;overflow:hidden}
.cmp-tab{padding:5px 12px;border:0;background:transparent;color:var(--muted,#8b93a1);font:500 12.5px var(--font-ui,system-ui,sans-serif);cursor:pointer}
.cmp-tab+.cmp-tab{border-left:1px solid var(--border,#3a3f47)}
.cmp-tab.active{background:var(--accent,#06b6d4);color:#001a24;font-weight:600}
.cmp-hbtn{flex:none;padding:5px 10px;border:1px solid var(--border,#3a3f47);border-radius:6px;background:transparent;color:inherit;
  font:12.5px var(--font-ui,system-ui,sans-serif);cursor:pointer}
.cmp-hbtn:hover{border-color:var(--accent,#06b6d4);color:var(--accent,#06b6d4)}
.cmp-hbtn.sm{padding:3px 8px;font-size:12px}
.cmp-bar{display:flex;align-items:center;flex-wrap:wrap;gap:6px 18px;padding:6px 12px;border-bottom:1px solid var(--border,#3a3f47);
  font-size:12px;color:var(--muted,#8b93a1)}
.cmp-grp{display:inline-flex;align-items:center;gap:6px}
.cmp-ib{width:26px;height:24px;padding:0;border:1px solid var(--border,#3a3f47);border-radius:5px;background:transparent;color:inherit;cursor:pointer}
.cmp-ib:hover{border-color:var(--accent,#06b6d4);color:var(--accent,#06b6d4)}
.cmp-bar input[type=range],.cmp-filter input[type=range]{width:110px;accent-color:var(--accent,#06b6d4)}
.cmp-filter input[type=range]{width:100%}
.cmp-val{min-width:40px;text-align:center;font-variant-numeric:tabular-nums;color:var(--text,#e6e8eb)}

.cmp-body{flex:1;display:flex;min-height:0}
.cmp-view{position:relative;flex:0 0 70%;min-width:0;background:#4b5058}
.cmp-pane{position:absolute;inset:0;overflow:auto;display:none}
.cmp-pane.active{display:block}
.cmp-pane-side.active{display:flex;overflow:hidden}
.cmp-sidewrap{position:relative;flex:1;min-width:0}
.cmp-sidewrap+.cmp-sidewrap{border-left:2px solid #2b2f35}
.cmp-sidecol{position:absolute;inset:0;overflow:auto}
.cmp-stage{position:relative;margin:16px auto;background:#fff;box-shadow:0 2px 12px rgba(0,0,0,.4)}
.cmp-layer{position:absolute;left:0;top:0;width:100%;height:100%;display:block}
.cmp-sharp{position:absolute;left:0;top:0;display:none;pointer-events:none}
#cmpRegLayer{position:absolute;inset:0;pointer-events:none}
.cmp-corner{position:absolute;top:8px;z-index:6;pointer-events:none}
.cmp-corner.l,.cmp-sidewrap .cmp-corner{left:10px}.cmp-corner.r{right:24px}
.cmp-corner .cmp-tag{font-size:12px;line-height:20px;padding:0 7px;box-shadow:0 1px 4px rgba(0,0,0,.4)}

#cmpSliderStage{cursor:ew-resize;touch-action:none;user-select:none}
.cmp-divider{position:absolute;top:0;bottom:0;width:0;border-left:2px solid var(--accent,#06b6d4);pointer-events:none;z-index:4}
.cmp-divider span{position:sticky;top:calc(50% - 14px);display:block;width:28px;height:28px;margin-left:-15px;border-radius:50%;
  background:var(--accent,#06b6d4);box-shadow:0 1px 6px rgba(0,0,0,.45)}
.cmp-divider span::before{content:'\\2194';display:block;text-align:center;color:#fff;font:700 15px/28px var(--font-ui,system-ui,sans-serif)}

.cmp-hl{position:absolute;z-index:5;border:2px solid #facc15;box-shadow:0 0 0 3px rgba(250,204,21,.35);pointer-events:none}
.cmp-hl.pulse{animation:cmpHl 1.2s ease-out}
@keyframes cmpHl{0%{box-shadow:0 0 0 0 rgba(250,204,21,.95)}100%{box-shadow:0 0 0 22px rgba(250,204,21,0)}}
.cmp-regbox{position:absolute;border:1px dashed rgba(235,20,45,.85)}
.cmp-regbox span{position:absolute;left:-1px;bottom:100%;padding:0 4px;background:rgba(235,20,45,.9);color:#fff;
  font:600 10px/15px var(--font-ui,system-ui,sans-serif);border-radius:3px 3px 0 0}

.cmp-loading{position:absolute;inset:0;z-index:10;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;
  background:rgba(20,23,27,.85);color:#e6e8eb;font-size:13px;text-align:center;padding:20px}
.cmp-loading.err .cmp-spin{display:none}
.cmp-loading.err .cmp-load-text{color:#fca5a5}
.cmp-load-text{white-space:pre-line;max-width:640px}
.cmp-prog{width:min(440px,85%);display:grid;grid-template-columns:auto 1fr auto;gap:8px 10px;align-items:center}
.cmp-prog-track{height:6px;background:rgba(255,255,255,.14);border-radius:3px;overflow:hidden}
.cmp-prog-track i{display:block;height:100%;width:0;background:var(--accent,#06b6d4);transition:width .15s}
.cmp-load-actions{display:flex;gap:8px}
.cmp-spin{width:26px;height:26px;border:3px solid rgba(255,255,255,.2);border-top-color:var(--accent,#06b6d4);border-radius:50%;
  animation:cmpSpin .8s linear infinite}
@keyframes cmpSpin{to{transform:rotate(360deg)}}

/* Bericht */
.cmp-report{flex:0 0 30%;min-width:0;display:flex;flex-direction:column;border-left:1px solid var(--border,#3a3f47)}
.cmp-report h3{margin:0;padding:10px 12px 6px;font-size:13px;font-weight:600}
.cmp-filter{padding:4px 12px 10px;display:grid;grid-template-columns:auto 1fr auto;gap:6px 10px;align-items:center;font-size:12px;
  color:var(--muted,#8b93a1);border-bottom:1px solid var(--border,#3a3f47)}
.cmp-summary{padding:8px 12px;font-size:12.5px;border-bottom:1px solid var(--border,#3a3f47)}
.cmp-summary .cmp-muted{color:var(--muted,#8b93a1);font-size:12px;margin-top:2px}
.cmp-note{margin-top:5px;color:#fbbf24;font-size:12px}
.cmp-list{list-style:none;margin:0;padding:6px;overflow:auto;flex:1}
.cmp-rep-item{width:100%;display:grid;grid-template-columns:24px 1fr auto;gap:3px 8px;align-items:center;padding:7px 8px;
  border:1px solid transparent;border-radius:6px;background:transparent;color:inherit;text-align:left;font:12.5px var(--font-ui,system-ui,sans-serif);cursor:pointer}
.cmp-rep-item:hover{background:rgba(127,127,127,.1);border-color:var(--border,#3a3f47)}
.cmp-rep-item.active{border-color:#facc15;background:rgba(250,204,21,.08)}
.cmp-rep-no{grid-row:span 2;width:22px;height:22px;border-radius:50%;background:rgba(235,20,45,.9);color:#fff;font-weight:700;font-size:11px;
  display:flex;align-items:center;justify-content:center}
.cmp-rep-loc{font-weight:600}
.cmp-rep-type{font-size:11px;padding:1px 7px;border-radius:9px}
.cmp-rep-type.t-add{background:rgba(34,197,94,.18);color:#4ade80}
.cmp-rep-type.t-rem{background:rgba(239,68,68,.18);color:#f87171}
.cmp-rep-type.t-mod{background:rgba(245,158,11,.18);color:#fbbf24}
.cmp-rep-meta{grid-column:2 / 4;display:flex;align-items:center;gap:8px;color:var(--muted,#8b93a1);font-size:11.5px}
.cmp-rep-bar{flex:1;height:4px;background:rgba(127,127,127,.25);border-radius:2px;overflow:hidden}
.cmp-rep-bar i{display:block;height:100%;background:#eb142d}
.cmp-rep-empty{padding:18px 10px;color:var(--muted,#8b93a1);font-size:12.5px;text-align:center}

.cmp-toast{position:fixed;left:50%;bottom:24px;transform:translate(-50%,20px);opacity:0;z-index:10100;padding:9px 16px;border-radius:8px;
  background:#1f2937;color:#fff;font:13px var(--font-ui,system-ui,sans-serif);box-shadow:0 6px 20px rgba(0,0,0,.35);transition:opacity .2s,transform .2s;pointer-events:none}
.cmp-toast.show{opacity:1;transform:translate(-50%,0)}
.cmp-toast.warn{background:#b45309}.cmp-toast.err{background:#b91c1c}

@media (max-width:900px){
  .cmp-body{flex-direction:column}
  .cmp-view{flex:1 1 62%}
  .cmp-report{flex:0 0 38%;border-left:0;border-top:1px solid var(--border,#3a3f47)}
}
`;

const CMP_OVERLAY_HTML = `<!-- ===================== S+L Explorer · PDF-Vergleich: Overlay ===================== -->
<div id="cmpOverlay" class="cmp-overlay" hidden>
  <div class="cmp-dialog" role="dialog" aria-modal="true" aria-label="Dokumentenvergleich">
    <div class="cmp-head">
      <div class="cmp-title">
        <span class="cmp-tag a">A</span><span class="cmp-name" id="cmpNameA"></span>
        <button type="button" class="cmp-swap" onclick="cmpSwap()" title="A und B tauschen">⇄</button>
        <span class="cmp-tag b">B</span><span class="cmp-name" id="cmpNameB"></span>
        <button type="button" class="cmp-swap" onclick="cmpOpenNative('A')" title="A im PDF-Viewer des Browsers öffnen">A ↗</button>
        <button type="button" class="cmp-swap" onclick="cmpOpenNative('B')" title="B im PDF-Viewer des Browsers öffnen">B ↗</button>
      </div>
      <div class="cmp-tabs" role="tablist">
        <button type="button" class="cmp-tab" data-mode="overlay" onclick="cmpSetMode('overlay')" title="Taste 1">Überlagerung</button>
        <button type="button" class="cmp-tab" data-mode="slider"  onclick="cmpSetMode('slider')"  title="Taste 2">Schieberegler</button>
        <button type="button" class="cmp-tab" data-mode="side"    onclick="cmpSetMode('side')"    title="Taste 3">Nebeneinander</button>
      </div>
      <button type="button" class="cmp-hbtn" onclick="cmpClose()" title="Esc">Schließen ✕</button>
    </div>

    <div class="cmp-bar">
      <span class="cmp-grp">
        <button type="button" class="cmp-ib" onclick="cmpStep(-1)" title="Vorherige Seite (←)">◀</button>
        <span class="cmp-val" id="cmpPageInfo">–</span>
        <button type="button" class="cmp-ib" onclick="cmpStep(1)" title="Nächste Seite (→)">▶</button>
      </span>
      <span class="cmp-grp">
        <button type="button" class="cmp-ib" onclick="cmpZoomBy(1/1.25)" title="Verkleinern (−)">−</button>
        <span class="cmp-val" id="cmpZoomInfo">–</span>
        <button type="button" class="cmp-ib" onclick="cmpZoomBy(1.25)" title="Vergrößern (+, Strg+Mausrad)">+</button>
        <button type="button" class="cmp-hbtn sm" onclick="cmpFit()" title="Einpassen (0)">Einpassen</button>
      </span>
      <label class="cmp-grp" data-modes="overlay">Deckkraft A
        <input type="range" id="cmpOpacity" min="0" max="100" step="1"><span class="cmp-val" id="cmpOpacityVal"></span></label>
      <label class="cmp-grp" title="Helligkeitsunterschied, ab dem ein Pixel als geändert gilt">Schwellwert
        <input type="range" id="cmpThr" min="8" max="200" step="1"><span class="cmp-val" id="cmpThrVal"></span></label>
      <label class="cmp-grp" data-modes="overlay"><input type="checkbox" id="cmpShowDiff"> Differenz rot</label>
    </div>

    <div class="cmp-body">
      <div class="cmp-view" id="cmpView">
        <div class="cmp-pane" id="cmpPane_overlay">
          <div class="cmp-stage">
            <canvas id="cmpCanvasOverlay" class="cmp-layer"></canvas>
            <canvas id="cmpSharpO" class="cmp-sharp"></canvas>
            <div id="cmpRegLayer"></div>
            <div class="cmp-hl" hidden></div>
          </div>
        </div>
        <div class="cmp-pane" id="cmpPane_slider">
          <div class="cmp-stage" id="cmpSliderStage">
            <canvas id="cmpSharpSB" class="cmp-sharp"></canvas><canvas id="cmpSharpSA" class="cmp-sharp"></canvas>
            <div class="cmp-divider" id="cmpDivider"><span></span></div>
            <div class="cmp-hl" hidden></div>
          </div>
        </div>
        <div class="cmp-pane cmp-pane-side" id="cmpPane_side">
          <div class="cmp-sidewrap">
            <span class="cmp-corner"><span class="cmp-tag a">A</span></span>
            <div class="cmp-sidecol" id="cmpSideA"><div class="cmp-stage" id="cmpSideStageA"><canvas id="cmpSharpA" class="cmp-sharp"></canvas><div class="cmp-hl" hidden></div></div></div>
          </div>
          <div class="cmp-sidewrap">
            <span class="cmp-corner"><span class="cmp-tag b">B</span></span>
            <div class="cmp-sidecol" id="cmpSideB"><div class="cmp-stage" id="cmpSideStageB"><canvas id="cmpSharpB" class="cmp-sharp"></canvas><div class="cmp-hl" hidden></div></div></div>
          </div>
        </div>
        <span class="cmp-corner l" data-modes="slider"><span class="cmp-tag a">A</span></span>
        <span class="cmp-corner r" data-modes="slider"><span class="cmp-tag b">B</span></span>

        <div class="cmp-loading" id="cmpLoading" hidden>
          <div class="cmp-spin"></div>
          <div class="cmp-load-text" id="cmpLoadText"></div>
          <div class="cmp-prog" id="cmpLoadBars">
            <span class="cmp-tag a">A</span><span class="cmp-prog-track"><i id="cmpProgA"></i></span><span class="cmp-val" id="cmpProgAVal">0 %</span>
            <span class="cmp-tag b">B</span><span class="cmp-prog-track"><i id="cmpProgB"></i></span><span class="cmp-val" id="cmpProgBVal">0 %</span>
          </div>
          <div class="cmp-load-actions" id="cmpLoadActions">
            <button type="button" class="cmp-hbtn" onclick="cmpOpen(cmp ? cmp.page : 1)">Erneut versuchen</button>
            <button type="button" class="cmp-hbtn" onclick="cmpClose()">Schließen</button>
          </div>
        </div>
      </div>

      <aside class="cmp-report">
        <h3>Änderungsbericht</h3>
        <div class="cmp-filter">
          <span title="Anteil geänderter Pixel je Rasterfeld, ab dem ein Feld zählt">Mindestgröße</span>
          <input type="range" id="cmpMinSize" min="0" max="500" step="5"><span class="cmp-val" id="cmpMinSizeVal"></span>
          <span title="Verschiebungen bis zu dieser Pixelzahl werden ignoriert">Toleranz</span>
          <input type="range" id="cmpTol" min="0" max="4" step="1"><span class="cmp-val" id="cmpTolVal"></span>
        </div>
        <div class="cmp-summary" id="cmpSummary"></div>
        <ol class="cmp-list" id="cmpReportList"></ol>
      </aside>
    </div>
  </div>
</div>
`;

const CMP_TOOLBAR_HTML = `<!-- PDF-Vergleich: Auswahl-Anzeige + Start-Button (erscheint nur bei A+B) -->
<span id="cmpSelChip" class="cmp-chip" hidden></span>
<button id="cmpStartBtn" class="cmp-start" type="button" hidden onclick="cmpOpen()">Vergleich starten ▶</button>
`;

// Datei-Objekt zu einer Tabellenzeile ermitteln (über den onclick des Download-Buttons)
function cmpFileFromRow(tr) {
  const oc = tr.querySelector('.dl-btn')?.getAttribute('onclick') || '';
  let m = oc.match(/downloadFile\((\d+)\)/);
  if (m) return allFiles[+m[1]] || null;
  m = oc.match(/downloadFileById\('([^']+)','([^']*)'\)/);
  if (m) {
    const pool = (typeof searchResultFiles !== 'undefined' && searchResultFiles) || [];
    return pool.find(f => (f.id || f.versionId) === m[1]) || { id: m[1], name: m[2], _path: '' };
  }
  return null;
}

function cmpDecorateTable() {
  document.querySelectorAll('#tableBody tr').forEach(tr => {
    const cell = tr.querySelector('td.actions-td > div');
    if (!cell || cell.querySelector('.cmp-btn')) return;
    const f = cmpFileFromRow(tr);
    if (f) cell.insertAdjacentHTML('beforeend', compareBtnHtml(cmpItemFromFile(f)));
  });
}

function cmpDecorateVersions() {
  document.querySelectorAll('#modalBody .version-table tbody tr').forEach(tr => {
    if (tr.querySelector('.cmp-btn')) return;
    const open = tr.querySelector('button[onclick^="openFile("]');
    const m = open?.getAttribute('onclick').match(/openFile\((\d+),'([^']+)'\)/);
    const f = m && allFiles[+m[1]];
    if (!f) return;
    const vNo = (tr.querySelector('.ver-num')?.textContent || '').trim();
    open.parentElement.insertAdjacentHTML('beforeend', compareBtnHtml(cmpItemFromVersion(f, m[2], vNo)));
  });
}

let cmpDecoRaf = 0;
function cmpScheduleDecorate() {
  cancelAnimationFrame(cmpDecoRaf);
  cmpDecoRaf = requestAnimationFrame(() => { cmpDecorateTable(); cmpDecorateVersions(); });
}

function cmpInstall() {
  if (document.getElementById('cmpOverlay')) return;
  const style = document.createElement('style');
  style.id = 'cmpStyles';
  style.textContent = CMP_CSS;
  document.head.appendChild(style);
  document.body.insertAdjacentHTML('beforeend', CMP_OVERLAY_HTML);

  const refresh = document.querySelector('.toolbar .btn.primary');
  if (refresh) refresh.insertAdjacentHTML('afterend', CMP_TOOLBAR_HTML);
  else document.querySelector('.toolbar')?.insertAdjacentHTML('beforeend', CMP_TOOLBAR_HTML);
  // Zweiter Start-Button im Kopf des Versions-Modals (das Modal verdeckt die Toolbar)
  document.querySelector('#versionModal .modal-close')?.insertAdjacentHTML('beforebegin',
    '<button id="cmpStartBtnModal" class="cmp-start" type="button" hidden onclick="cmpOpen()">Vergleich starten ▶</button>');

  // Tabelle und Versions-Modal werden per innerHTML neu gebaut → Buttons nach jedem Rendern ergänzen
  const mo = new MutationObserver(cmpScheduleDecorate);
  const tb = document.getElementById('tableBody'), mb = document.getElementById('modalBody');
  if (tb) mo.observe(tb, { childList: true });
  if (mb) mo.observe(mb, { childList: true, subtree: true });
  cmpScheduleDecorate();
  cmpUpdateUI();
  console.log('[S+L Vergleich] Modul geladen');
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', cmpInstall);
else cmpInstall();

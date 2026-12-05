/**
 * LEGO Scan backend (Google Apps Script web app, bound to your sheet).
 *
 * Script Properties (Project Settings > Script properties) - set these by hand, never in code:
 *   SECRET        a long random string; the app sends it with every request
 *   BRICKSET_KEY  your Brickset API key
 *
 * Requests are POSTed as text/plain JSON: { token, action, ... }
 *   lookup  { barcode }          -> { ok, found, setNumber, name, theme, year }
 *   bind    { barcode?, setNumber } -> same shape; looks the set up by number and caches barcode -> set.
 *           Brickset errors are caught: { ok:true, found:false, error } (the barcode -> set mapping is still saved).
 *   cache   {}                   -> { ok, rows: [{ barcode, setNumber, name, theme, year }] }  (all Lookup Cache rows)
 *   recount      { items: [{ setNumber, name, counted, ts }] } -> { ok, count }  (upsert by Set # in the Recount tab; counted <= 0 removes)
 *   recountReset {}              -> { ok }  (clears the Recount tab's rows; never touches the inventory tabs)
 * Every response also carries bsUsed: Brickset API calls made by this script today (UTC).
 * lookup() reads the Lookup Cache tab first and only calls Brickset on a miss.
 *   upsert  { scans: [...] }     -> { ok, count }   (insert, or update by Scan ID)
 *   remove  { ids: [...] }       -> { ok, count }
 *   version {}                   -> { ok, version }  (SCRIPT_VERSION; the app compares it with the version it expects)
 */
// Bump this whenever the app/script API or behaviour changes, and bump EXPECTED_SCRIPT in app.js to match.
const SCRIPT_VERSION = 4; // 2: exact set-number variants (75192-2 is looked up and returned as 75192-2, never as -1); 3: Check inventory data menu; 4: recount compare keeps variants, Refresh stale values menu
const STAGING = 'Scan Staging';
const CACHE = 'Lookup Cache';
const COLS = ['Timestamp', 'Destination', 'Set #', 'Set Name', 'Theme', 'Year', 'Qty', 'Condition', 'Barcode', 'Status', 'Scan ID',
  'Bought For', 'Purchase Date', 'Location', 'Box Cond.', 'Complete?', 'Shipping', 'Prep Cost',
  'Listing Status', 'Notes'];
// App field key -> staging column header (values come from the sheet's "Update values" menu, not the app)
const EXTRA = { boughtFor: 'Bought For', purchaseDate: 'Purchase Date', location: 'Location',
  boxCond: 'Box Cond.', complete: 'Complete?', shipping: 'Shipping', prepCost: 'Prep Cost',
  listingStatus: 'Listing Status', notes: 'Notes' };

function doPost(e) {
  const props = PropertiesService.getScriptProperties();
  let req;
  try { req = JSON.parse(e.postData.contents); } catch (err) { return out({ ok: false, error: 'bad json' }); }
  const secret = props.getProperty('SECRET');
  if (!secret || req.token !== secret) return out({ ok: false, error: 'unauthorized' });

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const bsKey = (props.getProperty('BRICKSET_KEY') || '').trim();
    let res;
    if (req.action === 'lookup') res = lookup(String(req.barcode || ''), bsKey);
    else if (req.action === 'bind') res = bindSet(String(req.barcode || ''), String(req.setNumber || ''), bsKey);
    else if (req.action === 'cache') res = cacheAll();
    else if (req.action === 'recount') res = recountUpsert(req.items || []);
    else if (req.action === 'recountReset') res = recountReset();
    else if (req.action === 'upsert') res = upsert(req.scans || []);
    else if (req.action === 'remove') res = remove(req.ids || []);
    else if (req.action === 'version') res = { ok: true, version: SCRIPT_VERSION };
    else res = { ok: false, error: 'unknown action' };
    res.bsUsed = bsCountToday(); // Brickset API calls this script has made today (UTC), so the app can show N/100
    return out(res);
  } catch (err) {
    return out({ ok: false, error: String(err) });
  } finally {
    lock.releaseLock();
  }
}

function doGet() { return out({ ok: true, service: 'lego-scan', version: SCRIPT_VERSION }); }

function out(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function sheet(name, header) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(name);
  if (!sh) { sh = ss.insertSheet(name); sh.appendRow(header); sh.setFrozenRows(1); }
  return sh;
}

// ---------- lookup ----------
function lookup(barcode, key) {
  if (!/^\d{12,13}$/.test(barcode)) return { ok: true, found: false };
  const cache = sheet(CACHE, ['Barcode', 'Set #', 'Set Name', 'Theme', 'Year', 'Cached At']);
  const last = cache.getLastRow();
  if (last > 1) {
    const rows = cache.getRange(2, 1, last - 1, 5).getDisplayValues();
    const hit = rows.find(r => r[0] === barcode);
    if (hit) return { ok: true, found: true, cached: true, setNumber: hit[1], name: hit[2], theme: hit[3], year: hit[4] };
  }
  if (!key) return { ok: false, error: 'BRICKSET_KEY not set' };

  // Brickset stores EAN-13 as-is and UPC-A as 12 digits. A 13-digit code starting with 0 is really a UPC-A,
  // so try the 12-digit form first (saves a call), then the 13-digit form. (Undocumented but verified.)
  const tries = barcode.length === 13 && barcode[0] === '0' ? [barcode.slice(1), barcode] : [barcode];
  for (const q of tries) {
    const set = bricksetQuery(q, key);
    if (set) {
      const rec = recFromSet(set);
      cachePut(barcode, rec);
      return Object.assign({ ok: true, found: true }, rec);
    }
  }
  return { ok: true, found: false };
}

// The stored set number: plain for variant 1 ("75192"), with the variant for any other ("75192-2").
function setId(number, variant) { const v = Number(variant) || 1; return String(number) + (v > 1 ? '-' + v : ''); }

function recFromSet(set) {
  return { setNumber: setId(set.number, set.numberVariant), name: set.name, theme: set.theme || '', year: set.year || '' };
}

// Insert or update one barcode -> set row in the Lookup Cache tab.
function cachePut(barcode, rec) {
  const cache = sheet(CACHE, ['Barcode', 'Set #', 'Set Name', 'Theme', 'Year', 'Cached At']);
  const last = cache.getLastRow();
  const existing = last > 1 ? cache.getRange(2, 1, last - 1, 3).getDisplayValues() : [];
  const i = existing.findIndex(r => r[0] === barcode);
  // A nameless result (Brickset failed or doesn't know the set) must not wipe a good row for the same set.
  if (i >= 0 && !rec.name && existing[i][2] && existing[i][1] === String(rec.setNumber)) return;
  const row = i >= 0 ? i + 2 : last + 1;
  const rng = cache.getRange(row, 1, 1, 6);
  rng.setNumberFormat('@');
  rng.setValues([[barcode, String(rec.setNumber), rec.name || '', rec.theme || '', String(rec.year || ''), new Date().toISOString()]]);
}

// The user typed a set number for a barcode Brickset didn't know (or just a set number to fill in details).
// Look the set up by number, and remember barcode -> set even if Brickset can't find the set.
function bindSet(barcode, setInput, key) {
  const m = /^(\d{3,6})(?:-(\d{1,2}))?$/.exec(setInput.trim());
  if (!m) return { ok: false, error: 'bad set number' };
  const variant = m[2] === undefined ? 1 : Number(m[2]);
  if (!variant) return { ok: false, error: 'bad set number' };
  const full = m[1] + '-' + variant; // the exact variant asked for; -1 only when none was typed
  let rec = null, error = '';
  if (!key) {
    error = 'BRICKSET_KEY not set';
  } else {
    try { // a Brickset error or daily-limit failure must not fail the request: the user's mapping is still saved
      const sets = bricksetGetSets({ setNumber: full }, key);
      // Only the exact variant counts. If Brickset answers with a different variant (e.g. -1 for a -2 request) it is no match.
      const hit = sets.find(s => String(s.number) === m[1] && (Number(s.numberVariant) || 1) === variant) || null;
      if (hit) rec = recFromSet(hit);
    } catch (e) { error = String((e && e.message) || e); }
  }
  const result = rec || { setNumber: setId(m[1], variant), name: '', theme: '', year: '' };
  if (/^\d{12,13}$/.test(barcode)) cachePut(barcode, result);
  // found:false with no error means Brickset really doesn't have this set; with an error it is only "unknown right now".
  const res = Object.assign({ ok: true, found: !!rec }, result);
  if (error) res.error = error;
  return res;
}

// ---------- Brickset daily call counter (the key allows about 100 getSets calls a day) ----------
function utcDay() { return Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd'); }
function bsCountToday() {
  const p = PropertiesService.getScriptProperties();
  return p.getProperty('BS_DAY') === utcDay() ? Number(p.getProperty('BS_COUNT') || 0) : 0;
}
function bsCountBump() {
  PropertiesService.getScriptProperties().setProperties({ BS_DAY: utcDay(), BS_COUNT: String(bsCountToday() + 1) });
}

// Every row of the Lookup Cache tab, so the app can match known barcodes offline without calling Brickset.
function cacheAll() {
  const cache = sheet(CACHE, ['Barcode', 'Set #', 'Set Name', 'Theme', 'Year', 'Cached At']);
  const last = cache.getLastRow();
  const rows = last > 1 ? cache.getRange(2, 1, last - 1, 5).getDisplayValues() : [];
  return { ok: true, rows: rows.filter(r => r[0] && r[1]).map(r => ({ barcode: r[0], setNumber: r[1], name: r[2], theme: r[3], year: r[4] })) };
}

function bricksetGetSets(params, key) {
  bsCountBump();
  // Built by hand: Brickset 500s if userHash is missing, and an object payload drops empty values.
  const body = 'apiKey=' + encodeURIComponent(key) + '&userHash=' +
    '&params=' + encodeURIComponent(JSON.stringify(params));
  const res = UrlFetchApp.fetch('https://brickset.com/api/v3.asmx/getSets', {
    method: 'post',
    contentType: 'application/x-www-form-urlencoded',
    payload: body,
    muteHttpExceptions: true,
  });
  const text = res.getContentText();
  let j;
  try { j = JSON.parse(text); } catch (e) { throw new Error('Brickset HTTP ' + res.getResponseCode() + ': ' + text.slice(0, 120)); }
  if (j.status !== 'success') throw new Error('Brickset: ' + (j.message || j.status));
  return j.sets || [];
}

function bricksetQuery(q, key) {
  const sets = bricksetGetSets({ query: q, pageSize: 5 }, key);
  // Only accept a set whose stored barcode really equals the query, so a text match can't mislabel a scan.
  const hit = sets.find(s => s.barcode && (s.barcode.EAN === q || s.barcode.UPC === q));
  return hit || null;
}

// ---------- staging rows ----------
function upsert(scans) {
  const sh = sheet(STAGING, COLS);
  if (sh.getMaxColumns() < COLS.length) sh.insertColumnsAfter(sh.getMaxColumns(), COLS.length - sh.getMaxColumns());
  sh.getRange(1, 1, 1, COLS.length).setValues([COLS]); // keep headers in sync with this script
  const idCol = COLS.indexOf('Scan ID') + 1;
  const last = sh.getLastRow();
  const ids = last > 1 ? sh.getRange(2, idCol, last - 1, 1).getDisplayValues().map(r => r[0]) : [];
  const statusCol = COLS.indexOf('Status') + 1;
  const statuses = last > 1 ? sh.getRange(2, statusCol, last - 1, 1).getDisplayValues().map(r => r[0]) : [];
  let n = 0;
  scans.forEach(s => {
    const k = ids.indexOf(s.id);
    if (k >= 0 && /^Moved/.test(statuses[k])) return; // already moved to inventory; don't resurrect or double-count
    const x = s.extra || {};
    const extraCols = Object.keys(EXTRA).reduce((o, k) => { o[EXTRA[k]] = x[k] || ''; return o; }, {});
    const base = { 'Timestamp': new Date(s.ts), 'Destination': s.dest, 'Set #': s.setNumber || '', 'Set Name': s.name || '',
      'Theme': s.theme || '', 'Year': s.year || '', 'Qty': s.qty, 'Condition': s.condition || '', 'Barcode': s.barcode || '',
      'Status': s.status === 'needs' ? 'Needs set number' : 'OK', 'Scan ID': s.id };
    const vals = Object.assign({}, extraCols, base);
    const row = COLS.map(c => vals[c]);
    const i = ids.indexOf(s.id);
    const r = i >= 0 ? i + 2 : sh.getLastRow() + 1;
    if (i < 0) ids.push(s.id);
    const rng = sh.getRange(r, 1, 1, COLS.length);
    sh.getRange(r, 3).setNumberFormat('@');
    sh.getRange(r, 9).setNumberFormat('@');
    sh.getRange(r, 11).setNumberFormat('@');
    rng.setValues([row]);
    n++;
  });
  return { ok: true, count: n };
}

function remove(idsToRemove) {
  const sh = sheet(STAGING, COLS);
  const idCol = COLS.indexOf('Scan ID') + 1;
  const statusCol = COLS.indexOf('Status') + 1;
  const last = sh.getLastRow();
  if (last < 2) return { ok: true, count: 0 };
  const ids = sh.getRange(2, idCol, last - 1, 1).getDisplayValues().map(r => r[0]);
  const statuses = sh.getRange(2, statusCol, last - 1, 1).getDisplayValues().map(r => r[0]);
  let n = 0;
  for (let i = ids.length - 1; i >= 0; i--) {
    if (idsToRemove.indexOf(ids[i]) >= 0 && !/^Moved/.test(statuses[i])) { sh.deleteRow(i + 2); n++; }
  }
  return { ok: true, count: n };
}

// ---------- recount: tally per set, kept apart from Scan Staging and the inventory ----------
const RECOUNT = 'Recount';
const RCOLS = ['Set #', 'Set Name', 'Counted', 'Updated'];
const COMPARE = 'Recount Compare';

function recountUpsert(items) {
  const sh = sheet(RECOUNT, RCOLS);
  sh.getRange(1, 1, 1, RCOLS.length).setValues([RCOLS]);
  const last = sh.getLastRow();
  const keys = last > 1 ? sh.getRange(2, 1, last - 1, 1).getDisplayValues().map(r => r[0]) : [];
  const del = [];
  let n = 0;
  items.forEach(it => {
    const key = String(it.setNumber);
    const i = keys.indexOf(key);
    if (Number(it.counted) <= 0) { if (i >= 0) { del.push(i + 2); keys[i] = null; } n++; return; }
    const r = i >= 0 ? i + 2 : keys.length + 2;
    if (i < 0) keys.push(key);
    sh.getRange(r, 1).setNumberFormat('@');
    sh.getRange(r, 1, 1, RCOLS.length).setValues([[key, it.name || '', Number(it.counted), new Date(it.ts || Date.now())]]);
    n++;
  });
  del.sort((a, b) => b - a).forEach(r => sh.deleteRow(r)); // bottom-up so row numbers stay valid
  return { ok: true, count: n };
}

function recountReset() {
  const sh = sheet(RECOUNT, RCOLS);
  const last = sh.getLastRow();
  if (last > 1) sh.deleteRows(2, last - 1);
  return { ok: true };
}

// Menu: LEGO Scan -> Compare recount to inventory. Read-only on the inventory tabs; writes the "Recount Compare" tab.
function compareRecount() {
  const ui = SpreadsheetApp.getUi();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const rc = ss.getSheetByName(RECOUNT);
  if (!rc || rc.getLastRow() < 2) { ui.alert('The "' + RECOUNT + '" tab is empty. Do a recount in the app first.'); return; }

  // Same rule as the inventory data check: "75192" and "75192-1" are one set, "75192-2" is a different variant (kept as 75192-2).
  const norm = v => setKey(v) || String(v).trim();
  const num = v => Number(String(v).replace(/[^\d.-]/g, '')) || 0;
  const names = {}, counted = {}, personal = {}, sale = {};

  rc.getRange(2, 1, rc.getLastRow() - 1, 3).getDisplayValues().forEach(r => {
    const k = norm(r[0]); if (!k) return;
    counted[k] = (counted[k] || 0) + num(r[2]);
    if (r[1] && !names[k]) names[k] = r[1];
  });
  const sumQty = (tab, nameHdr, into) => {
    const sh = ss.getSheetByName(tab);
    if (!sh || sh.getLastRow() < 2) return;
    const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
    const si = head.indexOf('Set #'), qi = head.indexOf('Qty'), ni = head.indexOf(nameHdr);
    if (si < 0 || qi < 0) return;
    sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getDisplayValues().forEach(r => {
      const k = norm(r[si]); if (!k) return;
      into[k] = (into[k] || 0) + num(r[qi]);
      if (ni >= 0 && r[ni] && !names[k]) names[k] = r[ni];
    });
  };
  sumQty('Personal Inventory', 'Item', personal);
  sumQty('Sale Inventory', 'Set Name', sale);

  const keys = Object.keys(Object.assign({}, counted, personal, sale));
  const rows = keys.map(k => {
    const c = counted[k] || 0, p = personal[k] || 0, s = sale[k] || 0, d = c - p - s;
    const note = c === 0 && p + s > 0 ? 'Not counted' : d === 0 ? 'OK' : d < 0 ? 'Missing ' + (-d) : 'Extra ' + d;
    return [k, names[k] || '', c, p, s, d, note];
  }).sort((a, b) => (a[5] === 0) - (b[5] === 0) || a[0].localeCompare(b[0], undefined, { numeric: true }));

  let out = ss.getSheetByName(COMPARE);
  if (!out) out = ss.insertSheet(COMPARE);
  out.clear();
  const head = ['Set #', 'Set Name', 'Counted', 'Personal Qty', 'Sale Qty', 'Difference', 'Note'];
  out.getRange(1, 1, 1, head.length).setValues([head]);
  out.setFrozenRows(1);
  out.getRange(2, 1, rows.length, 1).setNumberFormat('@');
  out.getRange(2, 1, rows.length, head.length).setValues(rows);
  const bg = rows.map(r => Array(head.length).fill(r[5] === 0 ? '#ffffff' : r[5] < 0 ? '#fce8e6' : '#fff4ce'));
  out.getRange(2, 1, rows.length, head.length).setBackgrounds(bg);

  const off = rows.filter(r => r[5] !== 0).length;
  ui.alert('Compared ' + rows.length + ' set(s): ' + (rows.length - off) + ' match, ' + off + ' differ.\n\nSee the "' + COMPARE + '" tab. ' +
    'Difference = Counted - (Personal + Sale). Your inventory tabs were not changed.');
}

// ---------- menu: Check inventory data (read-only on the inventory tabs; writes the "Data Check" tab) ----------
const DATA_CHECK = 'Data Check';
const STALE_DAYS = 30;
const CHECK_TABS = [
  { tab: 'Personal Inventory', nameHdr: 'Item', valueHdr: 'Value of One' },
  { tab: 'Sale Inventory', nameHdr: 'Set Name', valueHdr: 'Est. Sale Price' },
];
const ISSUES = [
  ['missing', 'Missing set number or name'],
  ['format', 'Set number in the wrong format (expected 12345 or 12345-2)'],
  ['both', 'Same set in both Personal and Sale Inventory'],
  ['dupe', 'Duplicate rows (same set, condition, cost, date and location)'],
  ['cache', 'Name does not match Lookup Cache'],
  ['blank', 'Value is blank'],
  ['stale', 'Value older than ' + STALE_DAYS + ' days (from Value Updated)'],
  ['nodate', 'Value has no readable Value Updated date'],
];

// "75192" and "75192-1" are the same set; "75192-2" is a different variant. null = not a valid set number.
function setKey(v) {
  const m = /^(\d{3,6})(?:-(\d{1,2}))?$/.exec(String(v).trim());
  if (!m) return null;
  const variant = m[2] === undefined ? 1 : Number(m[2]);
  if (!variant) return null;
  return variant > 1 ? m[1] + '-' + variant : m[1];
}

// Pure function (no Sheets calls) so it can be tested. tabs: [{ tab, nameHdr, valueHdr, found, head, display, raw }] where
// display/raw are the data rows below the header (getDisplayValues / getValues); data row i is sheet row i + 2.
// cacheRows: [[barcode, setNumber, name], ...] or null when the Lookup Cache tab does not exist.
function analyzeInventory(tabs, cacheRows, now) {
  const issues = [], notes = [], checked = {};
  const add = (type, t, row, set, name, detail) => issues.push({ type: type, tab: t.tab, row: row, set: set, name: name, detail: detail });
  const norm = s => String(s).toLowerCase().replace(/\s+/g, ' ').trim();
  const isDate = v => !!v && typeof v.getTime === 'function';

  const cacheNames = {}; // set key -> { normalised name: original name }
  if (cacheRows) {
    cacheRows.forEach(r => {
      const k = setKey(r[1]), n = String(r[2] || '').trim();
      if (k && n) { cacheNames[k] = cacheNames[k] || {}; cacheNames[k][norm(n)] = n; }
    });
  } else notes.push('Lookup Cache tab not found: name check skipped.');

  const bySet = {}; // set key -> { tab name: [rows] }, for the "same set in both tabs" check
  tabs.forEach(t => {
    if (!t.found) { notes.push('Tab "' + t.tab + '" not found: skipped.'); return; }
    const ix = h => t.head.indexOf(h);
    const iSet = ix('Set #'), iName = ix(t.nameHdr), iQty = ix('Qty'), iCond = ix('Condition'), iVal = ix(t.valueHdr), iUpd = ix(UPD_COL);
    if (iSet < 0) { notes.push('Tab "' + t.tab + '" has no "Set #" column: skipped.'); return; }
    if (iName < 0) notes.push('Tab "' + t.tab + '" has no "' + t.nameHdr + '" column: name checks skipped.');
    if (iVal < 0) notes.push('Tab "' + t.tab + '" has no "' + t.valueHdr + '" column: value checks skipped.');
    else if (iUpd < 0) notes.push('Tab "' + t.tab + '" has no "' + UPD_COL + '" column (run LEGO Scan > Update values): age check skipped.');
    const cell = (r, i) => i < 0 ? '' : String(t.display[r][i]).trim();
    const dupeCols = ['Condition', 'Bought For', 'Purchase Date', 'Location'].map(ix).filter(i => i >= 0);
    const groups = {};
    let n = 0;
    t.display.forEach((rowVals, r) => {
      const set = cell(r, iSet), name = cell(r, iName), row = r + 2;
      if (!(set || name || cell(r, iQty) || cell(r, iCond))) return; // empty / pre-formatted row (formula columns don't count)
      n++;
      const key = setKey(set);
      if (!set || (iName >= 0 && !name)) {
        add('missing', t, row, set, name, !set && iName >= 0 && !name ? 'no set number and no name' : !set ? 'no set number' : 'no name');
      }
      if (set && (key === null || String(t.display[r][iSet]) !== set)) add('format', t, row, set, name, 'Set # "' + t.display[r][iSet] + '"');
      if (key) {
        bySet[key] = bySet[key] || {};
        (bySet[key][t.tab] = bySet[key][t.tab] || []).push(row);
        const gk = key + '|' + dupeCols.map(i => norm(t.display[r][i])).join('|');
        (groups[gk] = groups[gk] || []).push(row);
        const names = cacheNames[key];
        if (name && names && !names[norm(name)]) {
          add('cache', t, row, set, name, 'sheet "' + name + '" vs cache "' + Object.keys(names).map(k => names[k]).slice(0, 2).join('" / "') + '"');
        }
      }
      if (iVal >= 0) {
        if (!cell(r, iVal)) add('blank', t, row, set, name, 'no ' + t.valueHdr);
        else if (iUpd >= 0) {
          const raw = t.raw[r][iUpd];
          let d = null;
          if (isDate(raw)) d = raw;
          else if (String(raw).trim()) { const p = new Date(String(raw).trim()); if (!isNaN(p.getTime())) d = p; }
          if (!d) add('nodate', t, row, set, name, String(raw).trim() ? 'unreadable date "' + raw + '"' : 'value present but ' + UPD_COL + ' is empty');
          else {
            const age = Math.floor((now.getTime() - d.getTime()) / 86400000);
            if (age > STALE_DAYS) add('stale', t, row, set, name, 'updated ' + d.toISOString().slice(0, 10) + ' (' + age + ' days ago)');
          }
        }
      }
    });
    Object.keys(groups).filter(k => groups[k].length > 1).forEach(k => groups[k].forEach(row => {
      const r = row - 2, others = groups[k].filter(x => x !== row);
      add('dupe', t, row, cell(r, iSet), cell(r, iName), 'same as row ' + others.join(', '));
    }));
    checked[t.tab] = n;
  });

  // the same set (same variant) in both tabs: every row of it, on both sides
  Object.keys(bySet).forEach(k => {
    const tabsHere = Object.keys(bySet[k]);
    if (tabsHere.length < 2) return;
    tabs.forEach(t => (bySet[k][t.tab] || []).forEach(row => {
      const other = tabsHere.filter(x => x !== t.tab).map(x => x + ' row ' + bySet[k][x].join(', ')).join('; ');
      const r = row - 2, iSet = t.head.indexOf('Set #'), iName = t.head.indexOf(t.nameHdr);
      add('both', t, row, String(t.display[r][iSet]).trim(), iName < 0 ? '' : String(t.display[r][iName]).trim(), 'also in ' + other);
    }));
  });

  const order = {}; ISSUES.forEach((x, i) => { order[x[0]] = i; });
  const tabOrder = {}; tabs.forEach((t, i) => { tabOrder[t.tab] = i; });
  issues.sort((a, b) => order[a.type] - order[b.type] || tabOrder[a.tab] - tabOrder[b.tab] || a.row - b.row);
  const counts = {}; ISSUES.forEach(x => { counts[x[0]] = 0; });
  issues.forEach(i => { counts[i.type]++; });
  return { issues: issues, counts: counts, notes: notes, checked: checked };
}

// Menu: LEGO Scan -> Check inventory data. Reads the two inventory tabs (never writes to them) and rewrites the "Data Check" tab.
function checkInventoryData() {
  const ui = SpreadsheetApp.getUi();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const tabs = CHECK_TABS.map(t => {
    const sh = ss.getSheetByName(t.tab);
    const res = Object.assign({}, t, { found: !!sh, head: [], display: [], raw: [] });
    if (!sh || sh.getLastColumn() < 1) return res;
    res.head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(h => String(h).trim());
    if (sh.getLastRow() > 1) {
      const rng = sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn());
      res.display = rng.getDisplayValues();
      res.raw = rng.getValues();
    }
    return res;
  });
  const cs = ss.getSheetByName(CACHE); // only read: the sheet() helper would create the tab
  const cacheRows = cs ? (cs.getLastRow() > 1 ? cs.getRange(2, 1, cs.getLastRow() - 1, 3).getDisplayValues() : []) : null;
  const now = new Date();
  const a = analyzeInventory(tabs, cacheRows, now);

  const W = 6, rows = [], bold = [], shade = [];
  const push = r => { while (r.length < W) r.push(''); rows.push(r); return rows.length; };
  push(['Data Check', 'Checked ' + Utilities.formatDate(now, Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm') + '. Inventory tabs were only read, never changed.']);
  push([Object.keys(a.checked).map(k => k + ': ' + a.checked[k] + ' rows').join('   ') || 'No inventory rows found.']);
  a.notes.forEach(n => push(['Note: ' + n]));
  push([]);
  bold.push(push(['Issue', 'Count']));
  ISSUES.forEach(x => { const r = push([x[1], a.counts[x[0]]]); if (a.counts[x[0]] > 0) shade.push(r); });
  push([]);
  bold.push(push(['Issue', 'Tab', 'Row', 'Set #', 'Name', 'Detail']));
  const label = {}; ISSUES.forEach(x => { label[x[0]] = x[1]; });
  a.issues.forEach(i => push([label[i.type], i.tab, i.row, i.set, i.name, i.detail]));
  if (!a.issues.length) push(['No issues found.']);

  let out = ss.getSheetByName(DATA_CHECK);
  if (!out) out = ss.insertSheet(DATA_CHECK);
  out.clear();
  out.getRange(1, 4, rows.length, 1).setNumberFormat('@'); // keep set numbers as text
  out.getRange(1, 1, rows.length, W).setValues(rows);
  bold.forEach(r => out.getRange(r, 1, 1, W).setFontWeight('bold'));
  out.getRange(1, 1).setFontWeight('bold').setFontSize(14);
  shade.forEach(r => out.getRange(r, 1, 1, 2).setBackground('#fce8e6'));
  out.setColumnWidth(1, 330); out.setColumnWidth(5, 220); out.setColumnWidth(6, 330);
  ss.setActiveSheet(out);

  ui.alert('Inventory data check', (a.issues.length ? a.issues.length + ' flagged row(s):\n\n' : 'No issues found.\n\n') +
    ISSUES.map(x => a.counts[x[0]] + '  ' + x[1]).join('\n') +
    (a.notes.length ? '\n\n' + a.notes.join('\n') : '') +
    '\n\nRow numbers are on the "' + DATA_CHECK + '" tab. Your inventory tabs were not changed.', ui.ButtonSet.OK);
}

// ---------- menu: move staging rows into the real inventory tabs ----------
// Only columns that exist in the target tab are written. Cells the scanner has no value for stay blank,
// except the Sale tab's per-row formulas (copied from the row above) and its Fee % / Target Profit defaults.
const TARGETS = {
  Personal: {
    tab: 'Personal Inventory', key: 'Set #', formulas: [], defaults: [],
    map: { 'Item': 'Set Name', 'Category': '@theme', 'Set #': 'Set #', 'Qty': 'Qty', 'Condition': 'Condition',
      'Bought For': 'Bought For', 'Purchase Date': 'Purchase Date',
      'Location': 'Location', 'Notes': 'Notes' },
  },
  Sale: {
    tab: 'Sale Inventory', key: 'Set #', formulas: ['Strike Price', 'Profit', 'ROI %'], defaults: ['Fee %', 'Target Profit'],
    map: { 'Set #': 'Set #', 'Set Name': 'Set Name', 'Theme': '@theme', 'Qty': 'Qty', 'Condition': 'Condition',
      'Box Cond.': 'Box Cond.', 'Complete?': 'Complete?', 'Bought For': 'Bought For', 'Purchase Date': 'Purchase Date',
      'Shipping': 'Shipping', 'Prep Cost': 'Prep Cost',
      'Status': 'Listing Status', 'Notes': 'Notes' },
  },
};
// Brickset theme name (lowercase) -> the word your dropdowns use. Anything not in your list is left blank.
const THEME_ALIAS = { 'marvel super heroes': 'Marvel', 'the lord of the rings': 'LOTR', 'lord of the rings': 'LOTR',
  'botanical collection': 'Botanicals', 'formula 1': 'F1', 'creator expert': 'Creator', 'creator 3-in-1': 'Creator' };

function onOpen() {
  SpreadsheetApp.getUi().createMenu('LEGO Scan')
    .addItem('Move selected staging rows to inventory', 'moveSelected')
    .addItem('Update values for selected rows (Brickset)', 'updateValues')
    .addItem('Compare recount to inventory', 'compareRecount')
    .addItem('Check inventory data', 'checkInventoryData')
    .addItem('Refresh stale values', 'refreshStaleValues')
    .addToUi();
}

// ---------- market values from the Brickset set page ----------
// Brickset's API has no market value, but each set page shows "Current value" (New / Used, from BrickLink) for
// many retired sets, and only the RRP for sets still in production.
//   Sealed/New -> the New value; anything else -> the Used value.
//   No market value on a set that is NOT retired (exit date in the future or to be announced) -> US retail price (RRP),
//     recorded as "Retail fallback".
//   No market value on a RETIRED set, or one with no exit date at all -> nothing is written and the row is flagged.
// Two helper columns are added to the tab: "Value Source" and "Value Updated".
const VALUE_TABS = {
  'Personal Inventory': { set: 'Set #', cond: 'Condition', qty: 'Qty', unit: 'Value of One', total: 'Estimated Current Value' },
  'Sale Inventory': { set: 'Set #', cond: 'Condition', price: 'Est. Sale Price' },
};
const SRC_COL = 'Value Source', UPD_COL = 'Value Updated';
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const MAX_VALUE_ROWS = 120, MAX_BLOCKED_IN_A_ROW = 3;

function parseBricksetDate(s) { // "31 Dec 01" -> Date (UTC), or null
  const m = /(\d{1,2})\s+([A-Za-z]{3})\w*\s+(\d{2,4})/.exec(s || '');
  if (!m || !(m[2].toLowerCase() in MONTHS)) return null;
  let y = Number(m[3]); if (y < 100) y += y > 70 ? 1900 : 2000;
  return new Date(Date.UTC(y, MONTHS[m[2].toLowerCase()], Number(m[1])));
}

function parseBricksetPage(html, now) {
  const money = s => { const m = /\$\s*([\d,]+(?:\.\d+)?)/.exec(s || ''); return m ? parseFloat(m[1].replace(/,/g, '')) : null; };
  const cv = /<dt>\s*Current value\s*<\/dt>\s*<dd>([\s\S]*?)<\/dd>/i.exec(html);
  const nw = cv ? /New:([\s\S]*?)(?:<br|$)/i.exec(cv[1]) : null;
  const us = cv ? /Used:([\s\S]*)$/i.exec(cv[1]) : null;
  const rrp = /<dt>\s*RRP\s*<\/dt>\s*<dd>([\s\S]*?)<\/dd>/i.exec(html);
  // Launch/exit reads "01 Jul 00 - 31 Dec 01"; the exit part can be a date, "{t.b.a}" or missing.
  let retired = null;
  const le = /<dt>\s*Launch\/exit\s*<\/dt>\s*<dd>([\s\S]*?)<\/dd>/i.exec(html);
  if (le) {
    const text = le[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (text) {
      const parts = text.split(/\s+-\s+/);
      const exit = parts.length > 1 ? parseBricksetDate(parts[1]) : null;
      retired = exit ? exit.getTime() <= (now || new Date()).getTime() : false;
    }
  }
  return { newValue: nw ? money(nw[1]) : null, usedValue: us ? money(us[1]) : null, rrp: rrp ? money(rrp[1]) : null, retired: retired };
}

// -> { status: 'ok', page } | { status: 'notfound' } | { status: 'blocked', detail }
function bricksetPage(setNum) {
  const n = /-\d+$/.test(setNum) ? setNum : setNum + '-1';
  let res;
  try {
    res = UrlFetchApp.fetch('https://brickset.com/sets/' + encodeURIComponent(n), {
      muteHttpExceptions: true, followRedirects: true,
      headers: { 'User-Agent': 'Mozilla/5.0 (personal LEGO inventory sheet)' },
    });
  } catch (e) { return { status: 'blocked', detail: String(e).slice(0, 80) }; }
  const code = res.getResponseCode();
  if (code === 404) return { status: 'notfound' };
  if (code !== 200) return { status: 'blocked', detail: 'HTTP ' + code };
  const html = res.getContentText();
  if (/<dt>\s*Number\s*<\/dt>/i.test(html)) return { status: 'ok', page: parseBricksetPage(html) };
  if (/Page not found/i.test(html)) return { status: 'notfound' };
  return { status: 'blocked', detail: 'unrecognised page (possibly a bot check)' };
}

// -> { price, source } or { flag }
function decideValue(page, condition) {
  const isNew = /^(sealed|new)$/i.test(String(condition).trim());
  if (page.newValue != null || page.usedValue != null) {
    const v = isNew ? page.newValue : page.usedValue;
    return v != null ? { price: v, source: isNew ? 'Brickset New' : 'Brickset Used' }
      : { flag: 'No ' + (isNew ? 'New' : 'Used') + ' value on Brickset' };
  }
  if (page.retired === false) return page.rrp != null ? { price: page.rrp, source: 'Retail fallback' } : { flag: 'No retail price listed' };
  if (page.retired === true) return { flag: 'Retired - no market value' };
  return { flag: 'No market value (status unknown)' };
}

// Find a header by name, or add it after the last used header (matching that header's formatting).
function ensureCol(sh, name) {
  const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  const i = head.indexOf(name);
  if (i >= 0) return i + 1;
  let last = head.length;
  while (last > 0 && String(head[last - 1]).trim() === '') last--;
  const c = last + 1;
  if (c > sh.getMaxColumns()) sh.insertColumnsAfter(sh.getMaxColumns(), c - sh.getMaxColumns());
  if (last > 0) sh.getRange(1, last).copyTo(sh.getRange(1, c), SpreadsheetApp.CopyPasteType.PASTE_FORMAT, false);
  sh.getRange(1, c).setValue(name);
  return c;
}

function updateValues() {
  const ui = SpreadsheetApp.getUi();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getActiveSheet();
  const t = VALUE_TABS[sh.getName()];
  if (!t) { ui.alert('Open "Personal Inventory" or "Sale Inventory" and select the rows to update first.'); return; }

  const list = ss.getActiveRangeList();
  const ranges = list ? list.getRanges() : [ss.getActiveRange()];
  const rowNums = {};
  ranges.forEach(r => { for (let i = r.getRow(); i < r.getRow() + r.getNumRows(); i++) if (i >= 2) rowNums[i] = true; });
  const rows = Object.keys(rowNums).map(Number).sort((a, b) => a - b);
  if (!rows.length) { ui.alert('Select the rows to update (not the header) first.'); return; }
  if (rows.length > MAX_VALUE_ROWS) { ui.alert('That is ' + rows.length + ' rows. Please select ' + MAX_VALUE_ROWS + ' or fewer at a time.'); return; }

  const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  const col = name => head.indexOf(name) + 1;
  const setCol = col(t.set), condCol = col(t.cond);
  const valueCols = (t.price ? [col(t.price)] : [col(t.unit), col(t.total)]).filter(c => c > 0);
  if (!setCol || !condCol || !valueCols.length) { ui.alert('Could not find the expected columns on this tab.'); return; }

  const todo = [], skipped = [];
  rows.forEach(r => {
    const setNum = String(sh.getRange(r, setCol).getDisplayValue()).trim();
    const cond = String(sh.getRange(r, condCol).getDisplayValue()).trim();
    if (!setNum) { skipped.push('row ' + r + ': no set number'); return; }
    if (!cond) { skipped.push('row ' + r + ' (' + setNum + '): no condition'); return; }
    const existing = valueCols.map(c => String(sh.getRange(r, c).getDisplayValue()).trim()).filter(Boolean);
    todo.push({ r: r, setNum: setNum, cond: cond, existing: existing.length ? existing[0] : '' });
  });
  if (!todo.length) { ui.alert('Nothing to update.\n\n' + skipped.join('\n')); return; }

  // Confirm. If some rows already hold a value, ask whether to overwrite them.
  const withValue = todo.filter(o => o.existing);
  const base = 'Look up ' + todo.length + ' row(s) on Brickset.\nSealed/New use the New value, everything else the Used value; ' +
    'not-yet-retired sets without a market value use retail; retired sets without one are flagged and left alone.';
  const skipNote = skipped.length ? '\n\nSkipping:\n' + skipped.join('\n') : '';
  let overwrite = true;
  if (withValue.length) {
    const eg = withValue.slice(0, 6).map(o => 'row ' + o.r + ' (' + o.setNum + ') has ' + o.existing).join('\n');
    const ans = ui.alert('Overwrite existing values?', withValue.length + ' of ' + todo.length + ' row(s) already have a value:\n' + eg +
      (withValue.length > 6 ? '\n...and ' + (withValue.length - 6) + ' more' : '') + '\n\n' + base + skipNote +
      '\n\nYes = overwrite them.   No = only fill the empty ones.   Cancel = stop.', ui.ButtonSet.YES_NO_CANCEL);
    if (ans === ui.Button.CANCEL || ans === ui.Button.CLOSE) return;
    overwrite = ans === ui.Button.YES;
  } else if (ui.alert('Update values', base + skipNote, ui.ButtonSet.YES_NO) !== ui.Button.YES) return;

  const work = overwrite ? todo : todo.filter(o => !o.existing);
  if (!overwrite) todo.filter(o => o.existing).forEach(o => skipped.push('row ' + o.r + ' (' + o.setNum + '): already has a value'));
  if (!work.length) { ui.alert('Nothing to update.\n\n' + skipped.join('\n')); return; }

  const srcCol = ensureCol(sh, SRC_COL), updCol = ensureCol(sh, UPD_COL);
  const pages = {};
  const updated = [], noPrice = [], notFound = [], blocked = [];
  let blockedStreak = 0, stoppedAt = -1;

  for (let k = 0; k < work.length; k++) {
    const o = work[k];
    if (!(o.setNum in pages)) {
      pages[o.setNum] = bricksetPage(o.setNum);
      Utilities.sleep(500); // be gentle with Brickset
      blockedStreak = pages[o.setNum].status === 'blocked' ? blockedStreak + 1 : 0;
      if (blockedStreak >= MAX_BLOCKED_IN_A_ROW) { stoppedAt = k; }
    }
    const pg = pages[o.setNum];
    const label = 'row ' + o.r + ' (' + o.setNum + ', ' + o.cond + ')';
    if (pg.status === 'blocked') { blocked.push(label + ': ' + pg.detail); if (stoppedAt >= 0) break; continue; }
    if (pg.status === 'notfound') {
      notFound.push(label + ': set not found on Brickset');
      if (!o.existing) sh.getRange(o.r, srcCol).setValue('Set not found on Brickset');
      continue;
    }
    const d = decideValue(pg.page, o.cond);
    if (d.flag) {
      noPrice.push(label + ': ' + d.flag);
      if (!o.existing) sh.getRange(o.r, srcCol).setValue(d.flag); // leave the value blank, say why
      continue;
    }
    writeValue(sh, t, col, valueCols, srcCol, updCol, o, d);
    updated.push(label + ': $' + d.price + ' - ' + d.source);
  }
  if (stoppedAt >= 0) {
    for (let k = stoppedAt + 1; k < work.length; k++) blocked.push('row ' + work[k].r + ' (' + work[k].setNum + '): not tried');
  }

  const lines = [
    'Updated: ' + updated.length,
    'Skipped: ' + skipped.length,
    'No price: ' + (noPrice.length + notFound.length) + (notFound.length ? ' (' + notFound.length + ' not found on Brickset)' : ''),
    'Fetch blocked: ' + blocked.length + (stoppedAt >= 0 ? ' (stopped early after ' + MAX_BLOCKED_IN_A_ROW + ' blocked requests in a row)' : ''),
  ];
  const detail = [].concat(updated, noPrice, notFound, blocked, skipped);
  ui.alert('Value update finished', lines.join('\n') + '\n\n' + detail.slice(0, 25).join('\n') +
    (detail.length > 25 ? '\n...and ' + (detail.length - 25) + ' more' : ''), ui.ButtonSet.OK);
}

// Write one decided value into a row (shared by "Update values" and "Refresh stale values").
// col(name) -> 1-based column or 0; d = { price, source } from decideValue.
function writeValue(sh, t, col, valueCols, srcCol, updCol, o, d) {
  if (t.price) {
    sh.getRange(o.r, col(t.price)).setValue(d.price);
  } else if (col(t.unit) && col(t.total) && col(t.qty)) {
    sh.getRange(o.r, col(t.unit)).setValue(d.price); // Value of One
    const u = sh.getRange(o.r, col(t.unit)).getA1Notation(), q = sh.getRange(o.r, col(t.qty)).getA1Notation();
    sh.getRange(o.r, col(t.total)).setFormula('=' + u + '*' + q); // Est. Current Value = value x qty
  } else {
    const qty = Number(sh.getRange(o.r, col(t.qty)).getValue()) || 1;
    sh.getRange(o.r, valueCols[0]).setValue(d.price * qty);
  }
  sh.getRange(o.r, srcCol).setValue(d.source);
  const dc = sh.getRange(o.r, updCol);
  dc.setNumberFormat('yyyy-mm-dd');
  dc.setValue(new Date());
}

// ---------- menu: Refresh stale values (Personal + Sale Inventory) ----------
// Finds rows whose value is blank or whose Value Updated is more than STALE_DAYS old, and refreshes them oldest first with
// the same rules as "Update values" (decideValue/writeValue: Value Source + Value Updated, no retail price for retired sets).
// Each distinct set costs one Brickset call; a run stops at REFRESH_RUN_CALLS calls and never goes past REFRESH_DAILY_CAP for the
// day (the same daily counter the app shows as N/100), so some rows can be left for the next run.
const REFRESH_RUN_CALLS = 40, REFRESH_DAILY_CAP = 80;
const GOOD_SOURCES = ['brickset new', 'brickset used', 'retail fallback'];

// Pure (no Sheets calls). tab: { tab, head, display, raw } with data rows below the header (data row i is sheet row i + 2).
// -> { rows: [{ tab, r, setNum, cond, existing, ts, blank }] oldest first, skipped: [text], flagged, noDate, notes }
function findStaleRows(tab, now) {
  const t = VALUE_TABS[tab.tab], res = { rows: [], skipped: [], flagged: 0, noDate: 0, notes: [] };
  const ix = h => tab.head.indexOf(h);
  const iSet = ix(t.set), iCond = ix(t.cond), iVal = ix(t.price || t.unit), iUpd = ix(UPD_COL), iSrc = ix(SRC_COL), iQty = ix('Qty');
  if (iSet < 0 || iCond < 0 || iVal < 0) { res.notes.push('"' + tab.tab + '": expected columns not found, skipped.'); return res; }
  tab.display.forEach((row, i) => {
    const r = i + 2, set = String(row[iSet]).trim(), cond = String(row[iCond]).trim(), val = String(row[iVal]).trim();
    if (!(set || cond || val || (iQty >= 0 && String(row[iQty]).trim()))) return; // empty / pre-formatted row
    let d = null;
    if (iUpd >= 0) {
      const raw = tab.raw[i][iUpd];
      if (raw && typeof raw.getTime === 'function') d = raw;
      else if (String(raw).trim()) { const p = new Date(String(raw).trim()); if (!isNaN(p.getTime())) d = p; }
    }
    const blank = !val;
    const old = !!d && (now.getTime() - d.getTime()) / 86400000 > STALE_DAYS;
    if (!blank && !d) res.noDate++;
    if (!blank && !old) return;
    if (blank && iSrc >= 0) { // blank because Brickset had no price last time ("Retired - no market value" ...): not worth another call
      const src = String(row[iSrc]).trim();
      if (src && GOOD_SOURCES.indexOf(src.toLowerCase()) < 0) { res.flagged++; return; }
    }
    const key = setKey(set);
    if (!set) { res.skipped.push(tab.tab + ' row ' + r + ': no set number'); return; }
    if (!key) { res.skipped.push(tab.tab + ' row ' + r + ': "' + set + '" is not a valid set number'); return; }
    if (!cond) { res.skipped.push(tab.tab + ' row ' + r + ' (' + set + '): no condition'); return; }
    res.rows.push({ tab: tab.tab, r: r, setNum: key, cond: cond, existing: val, ts: d ? d.getTime() : 0, blank: blank });
  });
  return res;
}

function refreshStaleValues() {
  const ui = SpreadsheetApp.getUi();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const now = new Date();
  const ctx = {}, all = [], skipped = [], notes = [];
  let flagged = 0, noDate = 0;
  Object.keys(VALUE_TABS).forEach(name => {
    const sh = ss.getSheetByName(name);
    if (!sh || sh.getLastColumn() < 1) { notes.push('Tab "' + name + '" not found: skipped.'); return; }
    const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(h => String(h).trim());
    let display = [], raw = [];
    if (sh.getLastRow() > 1) { const rng = sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()); display = rng.getDisplayValues(); raw = rng.getValues(); }
    const f = findStaleRows({ tab: name, head: head, display: display, raw: raw }, now);
    ctx[name] = { sh: sh, t: VALUE_TABS[name], head: head, srcCol: 0, updCol: 0 };
    f.rows.forEach(o => all.push(o)); f.skipped.forEach(s => skipped.push(s)); f.notes.forEach(n => notes.push(n));
    flagged += f.flagged; noDate += f.noDate;
  });
  all.sort((a, b) => a.ts - b.ts || (a.tab === b.tab ? a.r - b.r : (a.tab < b.tab ? -1 : 1))); // oldest first; never-updated rows first

  const used = bsCountToday();
  const budget = Math.min(REFRESH_RUN_CALLS, REFRESH_DAILY_CAP - used);
  const extra = (skipped.length ? '\n\nSkipping ' + skipped.length + ' row(s) that cannot be looked up:\n' + skipped.slice(0, 6).join('\n') + (skipped.length > 6 ? '\n...and ' + (skipped.length - 6) + ' more' : '') : '') +
    (flagged ? '\n\nNot included: ' + flagged + ' blank row(s) Brickset already had no price for (see Value Source); use "Update values" to retry those.' : '') +
    (notes.length ? '\n\n' + notes.join('\n') : '');
  if (!all.length) { ui.alert('Refresh stale values', 'Nothing to refresh: no row has a blank value or a Value Updated date older than ' + STALE_DAYS + ' days.' + extra, ui.ButtonSet.OK); return; }
  if (budget <= 0) { ui.alert('Refresh stale values', all.length + ' row(s) need a refresh, but today\'s Brickset count is ' + used + ' (this run stops at ' + REFRESH_DAILY_CAP + ' of the 100 a day). Try again tomorrow (UTC).' + extra, ui.ButtonSet.OK); return; }

  const byTab = {}; all.forEach(o => { byTab[o.tab] = (byTab[o.tab] || 0) + 1; });
  const blanks = all.filter(o => o.blank).length, sets = {}; all.forEach(o => { sets[o.setNum] = true; });
  const ans = ui.alert('Refresh stale values', all.length + ' row(s) need a refresh (' + Object.keys(byTab).map(k => byTab[k] + ' in ' + k).join(', ') + '): ' +
    blanks + ' with a blank value, ' + (all.length - blanks) + ' older than ' + STALE_DAYS + ' days.\n\n' +
    'Oldest first, same rules as "Update values". One Brickset call per distinct set (' + Object.keys(sets).length + ' here); this run stops at ' + budget +
    ' (limit ' + REFRESH_RUN_CALLS + ' per run; today\'s count is ' + used + ', daily cap ' + REFRESH_DAILY_CAP + '). Rows not reached stay for the next run.' + extra + '\n\nRefresh now?', ui.ButtonSet.YES_NO);
  if (ans !== ui.Button.YES) return;

  const pages = {}, updated = [], noPrice = [], blocked = [];
  let calls = 0, blockedStreak = 0, stopped = false, handled = 0;
  for (let k = 0; k < all.length && !stopped; k++) {
    const o = all[k], c = ctx[o.tab], label = o.tab + ' row ' + o.r + ' (' + o.setNum + ', ' + o.cond + ')';
    if (!(o.setNum in pages)) {
      if (calls >= budget) continue; // out of calls: later rows of an already-fetched set can still be done
      bsCountBump(); calls++;
      pages[o.setNum] = bricksetPage(o.setNum);
      Utilities.sleep(500); // be gentle with Brickset
      blockedStreak = pages[o.setNum].status === 'blocked' ? blockedStreak + 1 : 0;
      if (blockedStreak >= MAX_BLOCKED_IN_A_ROW) stopped = true;
    }
    const pg = pages[o.setNum];
    if (pg.status === 'blocked') { blocked.push(label + ': ' + pg.detail); continue; }
    const col = name => c.head.indexOf(name) + 1;
    const valueCols = (c.t.price ? [col(c.t.price)] : [col(c.t.unit), col(c.t.total)]).filter(x => x > 0);
    if (!c.srcCol) { c.srcCol = ensureCol(c.sh, SRC_COL); c.updCol = ensureCol(c.sh, UPD_COL); }
    if (pg.status === 'notfound') {
      handled++; noPrice.push(label + ': set not found on Brickset');
      if (o.blank) c.sh.getRange(o.r, c.srcCol).setValue('Set not found on Brickset');
      continue;
    }
    const d = decideValue(pg.page, o.cond);
    handled++;
    if (d.flag) {
      noPrice.push(label + ': ' + d.flag + (o.blank ? '' : ' (old value kept)'));
      if (o.blank) c.sh.getRange(o.r, c.srcCol).setValue(d.flag); // leave the value blank, say why
      continue;
    }
    writeValue(c.sh, c.t, col, valueCols, c.srcCol, c.updCol, o, d);
    updated.push(label + ': $' + d.price + ' - ' + d.source);
  }

  const left = all.length - updated.length - noPrice.length;
  const detail = [].concat(updated, noPrice, blocked);
  ui.alert('Refresh finished', 'Updated: ' + updated.length + '\nLeft to refresh: ' + left + (left ? ' (run it again to continue)' : '') +
    '\nNo price / not found: ' + noPrice.length + '\nFetch blocked: ' + blocked.length + (stopped ? ' (stopped early after ' + MAX_BLOCKED_IN_A_ROW + ' blocked requests in a row)' : '') +
    '\nBrickset calls this run: ' + calls + ' (today ' + bsCountToday() + ' of the 100 a day)' +
    (detail.length ? '\n\n' + detail.slice(0, 20).join('\n') + (detail.length > 20 ? '\n...and ' + (detail.length - 20) + ' more' : '') : ''), ui.ButtonSet.OK);
}

function listFor(sh, row, col) { // allowed dropdown values for a column, read from an existing row
  const rule = sh.getRange(row, col).getDataValidation();
  if (!rule || rule.getCriteriaType() !== SpreadsheetApp.DataValidationCriteria.VALUE_IN_LIST) return null;
  return rule.getCriteriaValues()[0];
}
function pick(list, value) { // case-insensitive match against a dropdown list
  const v = String(value).trim().toLowerCase();
  return (list || []).find(x => String(x).toLowerCase() === v) || null;
}

function moveSelected() {
  const ui = SpreadsheetApp.getUi();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const st = ss.getSheetByName(STAGING);
  if (!st || ss.getActiveSheet().getName() !== STAGING) {
    ui.alert('Open the "' + STAGING + '" tab and select the rows to move first.'); return;
  }
  const list = ss.getActiveRangeList();
  const ranges = list ? list.getRanges() : [ss.getActiveRange()];
  const rowNums = {};
  ranges.forEach(r => { for (let i = r.getRow(); i < r.getRow() + r.getNumRows(); i++) if (i >= 2) rowNums[i] = true; });
  const rows = Object.keys(rowNums).map(Number).sort((a, b) => a - b);
  if (!rows.length) { ui.alert('Select one or more scan rows (not the header) first.'); return; }

  const hdr = st.getRange(1, 1, 1, st.getLastColumn()).getValues()[0];
  const todo = [], skipped = [];
  rows.forEach(r => {
    const vals = st.getRange(r, 1, 1, hdr.length).getValues()[0];
    const o = {}; hdr.forEach((h, i) => { o[h] = vals[i]; });
    o._row = r;
    if (/^Moved/.test(o['Status'])) skipped.push('row ' + r + ': already moved');
    else if (o['Status'] === 'Needs set number' || !String(o['Set #']).trim()) skipped.push('row ' + r + ': needs a set number first');
    else if (!TARGETS[o['Destination']]) skipped.push('row ' + r + ': unknown destination');
    else todo.push(o);
  });
  if (!todo.length) { ui.alert('Nothing to move.\n\n' + skipped.join('\n')); return; }

  const per = todo.filter(o => o['Destination'] === 'Personal').length;
  const msg = 'Move ' + todo.length + ' row(s)? (' + per + ' to Personal Inventory, ' + (todo.length - per) + ' to Sale Inventory)' +
    (skipped.length ? '\n\nSkipping:\n' + skipped.join('\n') : '');
  if (ui.alert('Move to inventory', msg, ui.ButtonSet.YES_NO) !== ui.Button.YES) return;

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  const notes = [];
  try {
    todo.forEach(o => {
      const t = TARGETS[o['Destination']];
      const res = appendToInventory(ss, t, o);
      st.getRange(o._row, hdr.indexOf('Status') + 1).setValue('Moved to ' + t.tab + ' (row ' + res.row + ')');
      if (res.dupe) notes.push(o['Set #'] + ' (' + (o['Condition'] || 'no condition') + ') was already in ' + t.tab + ' - added as a separate row.');
      if (res.blankTheme) notes.push(o['Set #'] + ': theme "' + o['Theme'] + '" is not in your ' + t.tab + ' dropdown, left blank.');
    });
  } finally {
    lock.releaseLock();
  }
  ui.alert('Moved ' + todo.length + ' row(s).' + (notes.length ? '\n\n' + notes.join('\n') : ''));
}

function appendToInventory(ss, t, o) {
  const sh = ss.getSheetByName(t.tab);
  const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  const idx = name => head.indexOf(name) + 1;
  const keyCol = idx(t.key);

  // last row that really holds data (the key column), ignoring pre-formatted empty rows
  const keyVals = sh.getRange(1, keyCol, sh.getMaxRows(), 1).getDisplayValues();
  let last = 1, dupe = false;
  const setNum = String(o['Set #']).trim(), cond = String(o['Condition'] || '').toLowerCase();
  const condCol = idx('Condition');
  const condVals = condCol ? sh.getRange(1, condCol, sh.getMaxRows(), 1).getDisplayValues() : [];
  keyVals.forEach((r, i) => {
    if (String(r[0]).trim() !== '') last = i + 1;
    if (i > 0 && String(r[0]).trim() === setNum && (!condCol || String(condVals[i][0]).toLowerCase() === cond)) dupe = true;
  });
  const newRow = last + 1;
  if (newRow > sh.getMaxRows()) sh.insertRowsAfter(sh.getMaxRows(), 1);

  const src = sh.getRange(last, 1, 1, head.length), dst = sh.getRange(newRow, 1, 1, head.length);
  src.copyTo(dst, SpreadsheetApp.CopyPasteType.PASTE_FORMAT, false);
  src.copyTo(dst, SpreadsheetApp.CopyPasteType.PASTE_DATA_VALIDATION, false);

  t.formulas.forEach(name => {
    const c = idx(name); if (!c) return;
    const f = sh.getRange(last, c).getFormulaR1C1();
    if (f) sh.getRange(newRow, c).setFormulaR1C1(f);
  });
  t.defaults.forEach(name => {
    const c = idx(name); if (c) sh.getRange(newRow, c).setValue(sh.getRange(last, c).getValue());
  });

  let blankTheme = false;
  head.forEach((h, i) => {
    const from = t.map[h]; if (!from) return;
    let v = from === '@theme' ? o['Theme'] : o[from];
    if (v === '' || v === null || v === undefined) return;
    const allowed = listFor(sh, last, i + 1);
    if (from === '@theme') {
      const theme = THEME_ALIAS[String(v).toLowerCase()] || v;
      v = pick(allowed, theme);
      if (!v) { blankTheme = true; return; }
    } else if (allowed) {
      v = pick(allowed, v) || v; // fix capitalisation, e.g. "Open box" -> "Open Box"
    }
    const cell = sh.getRange(newRow, i + 1);
    if (h === 'Set #') cell.setNumberFormat('@');
    cell.setValue(v);
  });
  return { row: newRow, dupe: dupe, blankTheme: blankTheme };
}

/** 試算表讀寫。每個分頁第一列是標題，資料一律以純文字儲存。 */

function now_() { return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss'); }
function newId_(prefix) { return prefix + '-' + Utilities.getUuid().replace(/-/g, '').slice(0, 12); }

/** 使用者或 AI 給的文字若以 = 或 + 開頭，會被試算表當成公式執行，前面補一個空白。 */
function cell_(v) {
  if (v === null || v === undefined) return '';
  let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (s.length > 45000) s = s.slice(0, 45000) + '…（過長已截斷）';
  return /^[=+]/.test(s) ? ' ' + s : s;
}

function sheet_(name) {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sh) throw new Error('找不到分頁「' + name + '」，請先執行選單「初始化」');
  return sh;
}

function rows_(name) {
  const sh = sheet_(name);
  const cols = HEADERS[name];
  const last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, cols.length).getValues().map(function (r, i) {
    const o = { _row: i + 2 };
    cols.forEach(function (c, k) { o[c] = String(r[k]).trim(); });
    return o;
  }).filter(function (o) { return o[cols[0]] !== ''; });
}

function find_(name, id) {
  const key = HEADERS[name][0];
  const hit = rows_(name).filter(function (r) { return r[key] === id; })[0];
  return hit || null;
}

function where_(name, col, value) {
  return rows_(name).filter(function (r) { return r[col] === value; });
}

function append_(name, objs) {
  const list = Array.isArray(objs) ? objs : [objs];
  if (!list.length) return;
  const sh = sheet_(name);
  const cols = HEADERS[name];
  const start = sh.getLastRow() + 1;
  const missing = start + list.length - 1 - sh.getMaxRows();
  if (missing > 0) sh.insertRowsAfter(sh.getMaxRows(), missing);
  sh.getRange(start, 1, list.length, cols.length)
    .setNumberFormat('@')
    .setValues(list.map(function (o) { return cols.map(function (c) { return cell_(o[c]); }); }));
}

/** 依第一欄的 ID 更新部分欄位 */
function update_(name, id, patch) {
  const row = find_(name, id);
  if (!row) throw new Error('「' + name + '」找不到 ' + id);
  const sh = sheet_(name);
  Object.keys(patch).forEach(function (c) {
    const k = HEADERS[name].indexOf(c);
    if (k < 0) throw new Error('「' + name + '」沒有欄位 ' + c);
    sh.getRange(row._row, k + 1).setNumberFormat('@').setValue(cell_(patch[c]));
  });
}

function deleteWhere_(name, col, value) {
  const sh = sheet_(name);
  where_(name, col, value).map(function (r) { return r._row; }).sort(function (a, b) { return b - a; })
    .forEach(function (r) { sh.deleteRow(r); });
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const out = fn();
    SpreadsheetApp.flush();
    return out;
  } finally {
    lock.releaseLock();
  }
}

function log_(email, action, id, note) {
  append_(SHEET.LOG, { 時間: now_(), 帳號: email, 動作: action, 對象ID: id || '', 說明: note || '' });
}

function setting_(key) {
  const hit = find_(SHEET.SETTINGS, key);
  if (hit && hit['值'] !== '') return hit['值'];
  const def = DEFAULT_SETTINGS.filter(function (d) { return d[0] === key; })[0];
  if (!def) throw new Error('沒有設定項目 ' + key);
  return def[1];
}

function settingNumber_(key) {
  const n = Number(setting_(key));
  if (!isFinite(n) || n < 0) throw new Error('設定「' + key + '」必須是數字');
  return n;
}

function setupSheets_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  Object.keys(HEADERS).forEach(function (name) {
    const sh = ss.getSheetByName(name) || ss.insertSheet(name);
    sh.getRange(1, 1, 1, HEADERS[name].length).setValues([HEADERS[name]]).setFontWeight('bold');
    sh.setFrozenRows(1);
  });
  const have = rows_(SHEET.SETTINGS).map(function (r) { return r['項目']; });
  append_(SHEET.SETTINGS, DEFAULT_SETTINGS
    .filter(function (d) { return have.indexOf(d[0]) < 0; })
    .map(function (d) { return { 項目: d[0], 值: d[1], 說明: d[2] }; }));
}

/** 程式更新後，檢查者第一次開網頁時補上新的欄位標題與設定項目 */
function upgradeSheets_() {
  const props = PropertiesService.getScriptProperties();
  if (props.getProperty('SHEETS_VERSION') === APP_VERSION) return;
  withLock_(setupSheets_);
  props.setProperty('SHEETS_VERSION', APP_VERSION);
}

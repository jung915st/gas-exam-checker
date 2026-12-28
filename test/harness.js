// Loads all .gs files with in-memory fakes of the Apps Script services.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const DIR = path.join(__dirname, '..');
const OWNER = 'owner@mail.lres.tc.edu.tw';

function chain(target) {
  return new Proxy(target, { get: (t, p) => (p in t ? t[p] : () => chain(t)) });
}

class Range {
  constructor(sheet, r, c, nr, nc) { Object.assign(this, { sheet, r, c, nr: nr || 1, nc: nc || 1 }); }
  getValues() {
    return Array.from({ length: this.nr }, (_, i) => Array.from({ length: this.nc }, (_, j) => this.sheet.get(this.r + i, this.c + j)));
  }
  setValues(v) {
    assert.strictEqual(v.length, this.nr); v.forEach((row, i) => { assert.strictEqual(row.length, this.nc); row.forEach((x, j) => this.sheet.set(this.r + i, this.c + j, x)); });
    return chain(this);
  }
  setValue(v) { this.sheet.set(this.r, this.c, v); return chain(this); }
}
class Sheet {
  constructor(name) { this.name = name; this.cells = []; }
  get(r, c) { const v = (this.cells[r - 1] || [])[c - 1]; return v === undefined ? '' : v; }
  set(r, c, v) {
    assert.ok(typeof v === 'string', `${this.name} must only store text, got ${typeof v}`);
    assert.ok(!/^[=+]/.test(v), `formula written to ${this.name}: ${v}`);
    while (this.cells.length < r) this.cells.push([]);
    this.cells[r - 1][c - 1] = v;
  }
  getRange(r, c, nr, nc) { return chain(new Range(this, r, c, nr, nc)); }
  getLastRow() { for (let i = this.cells.length; i; i--) if (this.cells[i - 1].some((v) => v !== '' && v !== undefined)) return i; return 0; }
  getMaxRows() { return 1000; }
  setFrozenRows() {}
  deleteRow(r) { this.cells.splice(r - 1, 1); }
}

class Blob {
  constructor(bytes, type, name) { this.bytes = Buffer.from(bytes); this.type = type; this.name = name; }
  getBytes() { return Array.from(this.bytes, (b) => (b > 127 ? b - 256 : b)); }
  getName() { return this.name; }
  setName(n) { this.name = n; return this; }
  setContentType(t) { this.type = t; return this; }
  copyBlob() { return new Blob(this.bytes, this.type, this.name); }
  getDataAsString() { return this.bytes.toString('utf8'); }
}
const pdf = (name = 'exam.pdf', body = 'x') => new Blob('%PDF-1.7 ' + body, 'application/pdf', name);
/** Fake docx: "PK" + JSON map of part name to content, understood by the fake Utilities.unzip */
const docx = (parts, name = 'exam.docx') => new Blob('PK' + JSON.stringify(parts), 'application/zip', name);

function makeEnv() {
  const state = { user: OWNER, sheets: {}, props: {}, files: {}, triggers: [], mails: [], fetches: [], alerts: [], ai: null, publicByDefault: false, locked: false, seq: 0, clock: '2020-01-01 10:00:00' };
  const mkItem = (extra) => {
    const it = {
      id: 'F' + (++state.seq), trashed: false, sharing: state.publicByDefault ? 'DOMAIN' : 'PRIVATE', editors: [], viewers: [],
      getId: () => it.id, setTrashed(v) { it.trashed = v; }, getSharingAccess: () => it.sharing,
      setSharing(a) { if (!state.sharingStuck) it.sharing = a; return it; }, getEditors: () => it.editors, getViewers: () => it.viewers,
      setName(n) { it.name = n; return it; }, ...extra,
    };
    state.files[it.id] = it;
    return it;
  };
  const mkFile = (blob) => mkItem({ name: blob.getName(), getBlob: () => blob.copyBlob(), getAs: () => pdf('converted.pdf') });
  const mkFolder = (name) => mkItem({
    name, kids: [],
    getFoldersByName(n) { const hit = this.kids.filter((k) => k.name === n); return { hasNext: () => hit.length > 0, next: () => hit.shift() }; },
    createFolder(n) { const f = mkFolder(n); this.kids.push(f); return f; },
    createFile(b) { return mkFile(b); },
  });
  const ss = { getSheetByName: (n) => state.sheets[n] || null, insertSheet: (n) => (state.sheets[n] = new Sheet(n)), getId: () => ssFile.id };
  const ssFile = mkFile(new Blob('', '', 'db'));
  const mkTrigger = (kind) => { const t = { id: 'T' + (++state.seq), kind, getUniqueId: () => t.id }; state.triggers.push(t); return t; };

  const ctx = {
    console: { log() {}, warn() {} },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ss, flush() {},
      getUi() { if (state.web) throw new Error('Cannot call getUi from this context'); return { Button: { OK: 'OK' }, ButtonSet: { OK_CANCEL: 'OK_CANCEL' }, alert: (m) => state.alerts.push(m), prompt: () => ({ getSelectedButton: () => 'OK', getResponseText: () => state.promptText }) }; },
    },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => (k in state.props ? state.props[k] : null), setProperty(k, v) { state.props[k] = String(v); }, deleteProperty(k) { delete state.props[k]; } }) },
    LockService: { getScriptLock: () => ({ waitLock() { assert.ok(!state.locked, 'nested script lock'); state.locked = true; }, releaseLock() { state.locked = false; } }) },
    Session: { getActiveUser: () => ({ getEmail: () => state.user }), getEffectiveUser: () => ({ getEmail: () => OWNER }) },
    Utilities: {
      newBlob: (d, t, n) => new Blob(d, t, n || ''),
      zip: (blobs, name) => docx(Object.fromEntries(blobs.map((b) => [b.getName(), b.getDataAsString()])), name),
      formatDate: (d, tz) => (tz === 'America/Los_Angeles' ? '12:00:00' : state.clock), getUuid: () => String(++state.seq).padStart(12, '0').padEnd(32, '0'),
      base64Encode: (b) => Buffer.from(b.map((x) => x & 255)).toString('base64'),
      unzip: (b) => Object.entries(JSON.parse(b.bytes.slice(2).toString())).map(([n, c]) => new Blob(c, 'text/xml', n)),
    },
    DriveApp: {
      Access: { PRIVATE: 'PRIVATE' }, Permission: { EDIT: 'EDIT' }, createFolder: mkFolder,
      getFolderById: (id) => state.files[id], getFileById: (id) => state.files[id],
    },
    Drive: {
      Files: {
        create(meta, blob) { const f = mkFile(blob); if (meta.name) f.name = meta.name; f.mime = meta.mimeType; f.saves = 1; return { id: f.id }; },
        update(meta, id, blob) { assert.ok(state.files[id] && !state.files[id].trashed); Object.assign(state.files[id], { getBlob: () => blob.copyBlob() }); state.files[id].saves++; return { id }; },
      },
      Permissions: {
        create(p, id, opt) {
          assert.strictEqual(opt.sendNotificationEmail, false);
          if (state.shareFails) throw new Error('帳號不存在');
          state.files[id].viewers.push(p.role + ':' + p.emailAddress);
        },
      },
    },
    ScriptApp: {
      newTrigger: (fn) => ({ timeBased: () => ({ after: () => ({ create: () => mkTrigger('once:' + fn) }), everyMinutes: () => ({ create: () => mkTrigger('every:' + fn) }) }) }),
      getService: () => ({ getUrl: () => 'https://script.google.com/macros/s/ID/exec' }),
      getProjectTriggers: () => state.triggers.slice(), deleteTrigger(t) { state.triggers = state.triggers.filter((x) => x !== t); },
    },
    MailApp: { sendEmail: (...a) => state.mails.push(a) },
    HtmlService: {},
    UrlFetchApp: {
      fetch(url, opt) {
        assert.ok(!state.locked, 'AI must not be called while holding the lock');
        const body = JSON.parse(opt.payload);
        state.fetches.push({ url, opt, body });
        const r = state.ai(body, state.fetches.length);
        return {
          getResponseCode: () => r.code || 200, getHeaders: () => r.headers || {},
          getContentText: () => JSON.stringify(r.raw || {
            status: 'completed', steps: [{ type: 'thought' }, { type: 'model_output', content: [{ type: 'text', text: JSON.stringify(r.json) }] }],
            usage: { total_input_tokens: 10000, total_output_tokens: 2000, total_thought_tokens: 1000 },
          }),
        };
      },
    },
  };
  vm.createContext(ctx);
  const src = fs.readdirSync(DIR).filter((f) => f.endsWith('.gs')).sort().map((f) => fs.readFileSync(path.join(DIR, f), 'utf8')).join('\n');
  const names = [...src.matchAll(/^function (\w+)/gm)].map((m) => m[1]);
  vm.runInContext(src + `\n;globalThis.__x = { ${names.join(', ')}, CHECKLIST, HEADERS, STATUS, LEVELS_MATH, LEVELS_GENERAL };`, ctx);
  const plain = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const api = Object.fromEntries(names.map((n) => [n, (...a) => ctx.__x[n](...a)]));
  const as = (user, fn) => { const old = state.user; state.user = user; try { return fn(); } finally { state.user = old; } };
  return { state, api, names, as, plain, K: ctx.__x };
}

module.exports = { makeEnv, pdf, docx, Blob, OWNER };

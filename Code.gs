/** 網頁進入點、權限檢查與試算表選單 */

function doGet() {
  return HtmlService.createHtmlOutputFromFile('index')
    .setTitle('定期評量試卷檢查系統')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

// ---------- 權限 ----------
function currentEmail_() { return String(Session.getActiveUser().getEmail() || '').toLowerCase(); }
function ownerEmail_() { return String(Session.getEffectiveUser().getEmail() || '').toLowerCase(); }

function normalizeAccount_(v) {
  const s = String(v || '').trim().toLowerCase();
  return s && s.indexOf('@') < 0 ? s + '@' + SCHOOL_DOMAIN : s;
}

/** 檢查者＝部署者本人，另可在指令碼屬性 ADMIN_EMAILS 加入其他帳號（逗號分隔） */
function isAdmin_(email) {
  if (!email) return false;
  const extra = String(PropertiesService.getScriptProperties().getProperty('ADMIN_EMAILS') || '')
    .split(',').map(normalizeAccount_).filter(Boolean);
  return email === ownerEmail_() || extra.indexOf(email) >= 0;
}

function requireUser_() {
  const email = currentEmail_();
  if (!email) throw new Error('無法辨識登入帳號，請用學校 Google 帳號登入');
  return email;
}

function requireAdmin_() {
  const email = requireUser_();
  if (!isAdmin_(email)) throw new Error('沒有權限');
  return email;
}

/** 只有該份考卷的命題教師與檢查者能存取；其他人看到的訊息和「不存在」相同 */
function requireAssignment_(assignmentId, email) {
  const a = find_(SHEET.ASSIGNMENTS, String(assignmentId || ''));
  if (!a || (!isAdmin_(email) && normalizeAccount_(a['命題教師帳號']) !== email)) throw new Error('找不到這份考卷');
  return a;
}

// ---------- 網頁：共用 ----------
function apiBoot() {
  const email = requireUser_();
  const admin = isAdmin_(email);
  if (admin) upgradeSheets_();
  const sessions = rows_(SHEET.SESSIONS);
  const mine = rows_(SHEET.ASSIGNMENTS).filter(function (a) { return normalizeAccount_(a['命題教師帳號']) === email; });
  return {
    version: APP_VERSION, email: email, admin: admin, grades: GRADES, subjects: Object.keys(SUBJECTS), ratings: RATINGS.slice(0, 3),
    severities: SEVERITIES, categories: ['範圍'].concat(FINDING_CATEGORIES),
    selfItems: CHECKLIST.filter(function (c) { return c.by === 'self'; }).map(function (c) { return { id: c.id, text: c.text }; }),
    sessions: admin ? sessions.map(function (s) { return { id: s['場次ID'], name: s['名稱'], open: s['狀態'] === '開放' }; }).reverse() : [],
    mine: mine.map(function (a) {
      const s = sessions.filter(function (x) { return x['場次ID'] === a['場次ID']; })[0];
      return assignmentView_(a, s, false);
    }).filter(function (a) { return a.sessionName; }),
  };
}

function assignmentView_(a, session, admin) {
  const versions = where_(SHEET.VERSIONS, '分派ID', a['分派ID']).map(function (v) {
    const o = { id: v['版本ID'], no: Number(v['版次']), name: v['檔名'], at: v['上傳時間'], status: v['狀態'] };
    if (admin) { o.note = v['說明']; o.hasPages = !!v['頁面影像ID']; }
    else if (o.status === STATUS.FAILED) o.status = STATUS.CHECKING; // 技術問題由檢查者處理，不讓教師重複上傳
    return o;
  }).reverse();
  const view = {
    id: a['分派ID'], grade: a['年級'], subject: a['科目'], due: a['截止日'],
    status: !admin && a['狀態'] === STATUS.FAILED ? STATUS.CHECKING : a['狀態'],
    sessionName: session ? session['名稱'] : '', canUpload: !!session && session['狀態'] === '開放' && a['狀態'] !== STATUS.FINAL,
    units: unitsOf_(a['分派ID']), versions: versions, reportUrl: reportUrl_(a),
  };
  // 檢查者送出或定稿後，教師才看得到這一版的建議
  if (!admin) view.findings = [STATUS.FIXING, STATUS.FINAL].indexOf(a['狀態']) >= 0 && versions.length ? sentFindings_(versions[0].id).map(findingView_) : [];
  if (admin) { view.teacher = a['命題教師帳號']; view.teacherName = a['教師姓名']; }
  return view;
}

/** form 必須是唯一參數（google.script.run 才會帶檔案） */
function apiUploadExam(form) {
  const email = requireUser_();
  const a = requireAssignment_(form.assignmentId, email);
  const type = checkUpload_(form.file, MAX_EXAM_BYTES);
  if (type === 'docx') requireConvertible_(form.file);
  const self = {};
  CHECKLIST.filter(function (c) { return c.by === 'self'; }).forEach(function (c) {
    const r = form['self' + c.id];
    if (RATINGS.slice(0, 3).indexOf(r) < 0) throw new Error('請完成自我檢核：' + c.text);
    self[c.id] = r;
  });
  self.note = String(form.selfNote || '').slice(0, 500);
  assertUploadable_(a);
  const original = safeName_(form.file.getName());
  const file = saveFile_('考卷', original, form.file);
  try {
    return withLock_(function () {
      const fresh = requireAssignment_(a['分派ID'], email);
      assertUploadable_(fresh);
      const old = where_(SHEET.VERSIONS, '分派ID', a['分派ID']);
      const no = old.reduce(function (m, v) { return Math.max(m, Number(v['版次'])); }, 0) + 1;
      old.filter(function (v) { return v['狀態'] !== STATUS.SUPERSEDED; }).forEach(function (v) {
        cancelJobs_(v['版本ID']);
        update_(SHEET.VERSIONS, v['版本ID'], { 狀態: STATUS.SUPERSEDED });
      });
      const session = find_(SHEET.SESSIONS, a['場次ID']);
      file.setName(safeName_(session['名稱'] + '_' + a['年級'] + '年級' + a['科目'] + '_v' + no) + '.' + type);
      const id = newId_('V');
      append_(SHEET.VERSIONS, {
        版本ID: id, 分派ID: a['分派ID'], 版次: no, 檔名: original, 檔案ID: file.getId(), 類型: type,
        上傳者: email, 上傳時間: now_(), 狀態: STATUS.CHECKING, 自我檢核: JSON.stringify(self),
        說明: '等待命題教師的瀏覽器產生頁面影像。超過 10 分鐘還是這樣時，請按「重新檢查」。',
      });
      update_(SHEET.ASSIGNMENTS, a['分派ID'], { 狀態: STATUS.CHECKING });
      log_(email, '上傳考卷', id, '第 ' + no + ' 版');
      return { versionId: id, no: no };
    });
  } catch (e) {
    file.setTrashed(true);
    throw e;
  }
}

function assertUploadable_(a) {
  const session = find_(SHEET.SESSIONS, a['場次ID']);
  if (!session || session['狀態'] !== '開放') throw new Error('這次評量已關閉，不能上傳');
  if (a['狀態'] === STATUS.FINAL) throw new Error('這份考卷已定稿，不能再上傳');
  if (a['狀態'] === STATUS.FIXING) {
    const cur = where_(SHEET.VERSIONS, '分派ID', a['分派ID']).pop();
    const open = sentFindings_(cur['版本ID']).filter(function (f) { return !f['教師回覆']; }).length;
    if (open) throw new Error('還有 ' + open + ' 項建議沒有回覆，請先逐項回覆並儲存，再上傳修正版');
  }
  if (!unitsOf_(a['分派ID']).length) throw new Error('檢查者還沒有設定評量範圍，請稍後再上傳');
}

function apiDownloadExam(versionId) {
  const email = requireUser_();
  const v = find_(SHEET.VERSIONS, String(versionId || ''));
  if (!v) throw new Error('找不到這份考卷');
  requireAssignment_(v['分派ID'], email);
  const blob = DriveApp.getFileById(v['檔案ID']).getBlob();
  withLock_(function () { log_(email, '下載考卷', v['版本ID'], ''); });
  return { name: v['檔名'], mime: v['類型'] === 'docx' ? MIME.DOCX : MIME.PDF, data: Utilities.base64Encode(blob.getBytes()) };
}

/** 可以重新產生影像或重新檢查的版本；其他人的考卷和「不存在」的訊息相同 */
function requireCurrentVersion_(versionId, email) {
  const v = find_(SHEET.VERSIONS, String(versionId || ''));
  if (!v) throw new Error('找不到這份考卷');
  requireAssignment_(v['分派ID'], email);
  if (v['狀態'] === STATUS.SUPERSEDED) throw new Error('只能檢查最新一版考卷');
  if (v['狀態'] === STATUS.FINAL) throw new Error('這份考卷已定稿');
  if (v['狀態'] === STATUS.FIXING) throw new Error('建議已送給教師，要重新檢查請先按「收回」');
  if (v['頁面影像ID'] && !isAdmin_(email)) throw new Error('這份考卷已經開始檢查');
  return v;
}

/** 回傳考卷的 PDF 給瀏覽器轉成影像；docx 先在這裡轉檔 */
function apiExamPdf(versionId) {
  const email = requireUser_();
  const v = requireCurrentVersion_(versionId, email);
  if (v['PDF檔案ID'] || v['類型'] !== 'docx') {
    return Utilities.base64Encode(DriveApp.getFileById(v['PDF檔案ID'] || v['檔案ID']).getBlob().getBytes());
  }
  const file = DriveApp.getFileById(v['檔案ID']);
  const stats = docxStats_(docxPart_(file.getBlob(), 'word/document.xml'), docxPart_(file.getBlob(), 'word/styles.xml'));
  const blob = docxToPdf_(file);
  const pdf = saveFile_('考卷', safeName_(v['檔名'].replace(/\.docx$/i, '')) + '（系統轉檔）.pdf', blob);
  withLock_(function () { update_(SHEET.VERSIONS, v['版本ID'], { PDF檔案ID: pdf.getId(), docx統計: JSON.stringify(stats) }); });
  return Utilities.base64Encode(pdf.getBlob().getBytes());
}

/** 收下頁面影像並開始檢查 */
function apiAttachPages(versionId, pages) {
  const email = requireUser_();
  const v = requireCurrentVersion_(versionId, email);
  const file = savePages_(pages, v['檔名']);
  try {
    withLock_(function () {
      requireCurrentVersion_(versionId, email);
      cancelJobs_(v['版本ID']);
      update_(SHEET.VERSIONS, v['版本ID'], { 頁面影像ID: file.getId() });
      setVersionStatus_(v['版本ID'], STATUS.CHECKING, '');
      enqueue_('考卷', v['版本ID']);
      log_(email, '開始檢查', v['版本ID'], pages.length + ' 頁');
      wakeQueue_();
    });
  } catch (e) {
    file.setTrashed(true);
    throw e;
  }
}

// ---------- 網頁：檢查者 ----------
function apiSaveSession(input) {
  const email = requireAdmin_();
  const name = String((input && input.name) || '').trim();
  if (!name) throw new Error('請填評量名稱');
  return withLock_(function () {
    const id = input.id || newId_('S');
    const patch = { 名稱: name, 狀態: input.open === false ? '關閉' : '開放' };
    if (input.id) update_(SHEET.SESSIONS, id, patch);
    else append_(SHEET.SESSIONS, Object.assign({ 場次ID: id, 建立時間: now_() }, patch));
    log_(email, '儲存評量場次', id, name);
    return id;
  });
}

function apiSession(sessionId) {
  requireAdmin_();
  const s = find_(SHEET.SESSIONS, String(sessionId || ''));
  if (!s) throw new Error('找不到這次評量');
  const jobs = rows_(SHEET.JOBS);
  const books = rows_(SHEET.TEXTBOOKS);
  const findings = rows_(SHEET.FINDINGS).filter(isSent_);
  return {
    id: s['場次ID'], name: s['名稱'], open: s['狀態'] === '開放',
    monthCost: Math.round(monthCost_() * 100) / 100, costCap: settingNumber_('每月費用上限USD'),
    assignments: where_(SHEET.ASSIGNMENTS, '場次ID', s['場次ID']).map(function (a) {
      const view = assignmentView_(a, s, true);
      view.textbooks = books.filter(function (t) { return t['分派ID'] === a['分派ID']; }).map(function (t) {
        const work = jobs.filter(function (j) { return j['對象ID'] === t['教材ID']; }).pop();
        return { id: t['教材ID'], name: t['檔名'], status: t['狀態'], note: t['說明'] || (work && waitMs_(work) ? jobStatus_(work) : '') };
      });
      const cur = view.versions[0];
      const job = cur && jobs.filter(function (j) { return j['對象ID'] === cur.id; }).pop();
      view.step = jobStatus_(job);
      if (cur) cur.confirmed = findings.some(function (f) { return f['版本ID'] === cur.id; });
      if (a['狀態'] === STATUS.FIXING) {
        const sent = findings.filter(function (f) { return f['版本ID'] === cur.id; });
        view.step = '教師已回覆 ' + sent.filter(function (f) { return f['教師回覆']; }).length + ' / ' + sent.length + ' 項';
      }
      return view;
    }).sort(function (x, y) {
      return GRADES.indexOf(x.grade) - GRADES.indexOf(y.grade) || Object.keys(SUBJECTS).indexOf(x.subject) - Object.keys(SUBJECTS).indexOf(y.subject);
    }),
  };
}

function apiSaveAssignment(input) {
  const email = requireAdmin_();
  if (GRADES.indexOf(input.grade) < 0) throw new Error('請選年級');
  if (!SUBJECTS[input.subject]) throw new Error('請選科目');
  const account = normalizeAccount_(input.teacher);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(account)) throw new Error('命題教師帳號格式錯誤');
  if (input.due && !/^\d{4}-\d{2}-\d{2}$/.test(input.due)) throw new Error('截止日格式錯誤');
  const units = parseUnits_(input.units);
  return withLock_(function () {
    const s = find_(SHEET.SESSIONS, input.sessionId);
    if (!s) throw new Error('找不到這次評量');
    const same = where_(SHEET.ASSIGNMENTS, '場次ID', input.sessionId).filter(function (a) {
      return a['年級'] === input.grade && a['科目'] === input.subject && a['分派ID'] !== input.id;
    });
    if (same.length) throw new Error(input.grade + '年級' + input.subject + '已經分派過了');
    const id = input.id || newId_('A');
    const patch = { 年級: input.grade, 科目: input.subject, 命題教師帳號: account, 教師姓名: String(input.teacherName || '').trim(), 截止日: input.due || '' };
    if (input.id) {
      const cur = find_(SHEET.ASSIGNMENTS, id);
      if (!cur || cur['場次ID'] !== input.sessionId) throw new Error('找不到這份分派');
      if (normalizeAccount_(cur['命題教師帳號']) !== account && where_(SHEET.VERSIONS, '分派ID', id).length) {
        throw new Error('已經有人上傳考卷，不能改命題教師，否則新教師會看到前一位教師的考卷');
      }
      update_(SHEET.ASSIGNMENTS, id, patch);
    } else {
      append_(SHEET.ASSIGNMENTS, Object.assign({ 分派ID: id, 場次ID: input.sessionId, 狀態: STATUS.WAITING }, patch));
    }
    deleteWhere_(SHEET.UNITS, '分派ID', id);
    append_(SHEET.UNITS, units.map(function (u, i) { return { 分派ID: id, 順序: i + 1, 單元名稱: u.name, 授課節數: u.periods || '' }; }));
    log_(email, '儲存命題分派', id, input.grade + '年級' + input.subject);
    return id;
  });
}

function apiUploadTextbook(form) {
  const email = requireAdmin_();
  const a = requireAssignment_(form.assignmentId, email);
  const type = checkUpload_(form.file, MAX_TEXTBOOK_BYTES);
  const name = safeName_(form.file.getName());
  const file = saveFile_('教材', name, form.file);
  return withLock_(function () {
    const id = newId_('T');
    append_(SHEET.TEXTBOOKS, { 教材ID: id, 分派ID: a['分派ID'], 檔名: name, 檔案ID: file.getId(), 類型: type, 上傳時間: now_(), 狀態: '整理中' });
    enqueue_('教材', id);
    log_(email, '上傳教材', id, name);
    wakeQueue_();
    return id;
  });
}

function apiDeleteTextbook(textbookId) {
  const email = requireAdmin_();
  withLock_(function () {
    const t = find_(SHEET.TEXTBOOKS, String(textbookId || ''));
    if (!t) throw new Error('找不到這份教材');
    cancelJobs_(t['教材ID']);
    DriveApp.getFileById(t['檔案ID']).setTrashed(true);
    deleteWhere_(SHEET.DIGESTS, '教材ID', t['教材ID']);
    deleteWhere_(SHEET.TEXTBOOKS, '教材ID', t['教材ID']);
    log_(email, '刪除教材', t['教材ID'], t['檔名']);
  });
}

/** 重新檢查最新一版考卷，或重新整理教材 */
function apiRerun(kind, targetId) {
  const email = requireAdmin_();
  const exam = kind === '教材' ? null : find_(SHEET.VERSIONS, targetId);
  if (exam && exam['類型'] === 'docx') requireConvertible_(DriveApp.getFileById(exam['檔案ID']).getBlob());
  withLock_(function () {
    if (kind === '教材') {
      if (!find_(SHEET.TEXTBOOKS, targetId)) throw new Error('找不到這份教材');
      cancelJobs_(targetId);
      update_(SHEET.TEXTBOOKS, targetId, { 狀態: '整理中', 說明: '' });
      enqueue_('教材', targetId);
    } else {
      if (!requireCurrentVersion_(targetId, email)['頁面影像ID']) throw new Error('還沒有頁面影像，請重新整理網頁再按「重新檢查」');
      cancelJobs_(targetId);
      setVersionStatus_(targetId, STATUS.CHECKING, '');
      enqueue_('考卷', targetId);
    }
    log_(email, '重新檢查', targetId, kind);
    wakeQueue_();
  });
}

function apiResult(versionId) {
  const email = requireAdmin_();
  const v = find_(SHEET.VERSIONS, String(versionId || ''));
  if (!v) throw new Error('找不到這份考卷');
  const a = requireAssignment_(v['分派ID'], email);
  const questions = questionsOf_(v['版本ID']);
  const prev = previousSent_(v);
  const all = where_(SHEET.FINDINGS, '版本ID', v['版本ID']);
  return {
    versionId: v['版本ID'], no: Number(v['版次']), grade: a['年級'], subject: a['科目'], status: v['狀態'], note: v['說明'],
    reportUrl: reportUrl_(a),
    previous: prev ? { no: Number(prev['版次']), findings: sentFindings_(prev['版本ID']).map(findingView_) } : null,
    questions: questions,
    blueprint: blueprint_(unitsOf_(a['分派ID']), questions, SUBJECTS[a['科目']], settingNumber_('配分差距門檻')),
    rejected: all.filter(isRejected_).map(function (f) {
      return { id: f['建議ID'], no: f['題號'], problem: f['問題說明'], why: reviewText_(f).replace(/^不成立：/, '') };
    }),
    findings: all.filter(function (f) { return !isRejected_(f); }).map(function (f) {
      return Object.assign(findingView_(f), { confidence: f['把握程度'], confirm: f['檢查者確認'], review: reviewText_(f) });
    }).sort(function (x, y) { return SEVERITIES.indexOf(x.severity) - SEVERITIES.indexOf(y.severity); }),
    checklist: where_(SHEET.CHECKLIST, '版本ID', v['版本ID']).map(function (c) {
      return { id: Number(c['項次']), text: c['項目'], result: c['結果'], note: c['說明'], by: c['檢查方式'] };
    }).sort(function (x, y) { return x.id - y.id; }),
  };
}

// ---------- 試算表選單 ----------
function onOpen() {
  SpreadsheetApp.getUi().createMenu('試卷檢查')
    .addItem('初始化（分頁、資料夾、背景工作）', 'menuSetup')
    .addItem('設定 Gemini API 金鑰', 'menuSetApiKey')
    .addItem('檢查設定', 'menuCheck')
    .addToUi();
}

function menuSetup() {
  requireAdmin_();
  setupSheets_();
  rootFolder_();
  installSweeper_();
  SpreadsheetApp.getUi().alert('初始化完成。下一步：設定 Gemini API 金鑰。');
}

function menuSetApiKey() {
  requireAdmin_();
  const ui = SpreadsheetApp.getUi();
  const r = ui.prompt('設定 Gemini API 金鑰', '貼上金鑰後按確定。金鑰存在指令碼屬性，不會寫進試算表。', ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  const key = r.getResponseText().trim();
  if (!key) return;
  PropertiesService.getScriptProperties().setProperty('GEMINI_API_KEY', key);
  PropertiesService.getScriptProperties().deleteProperty('AI_SKIP'); // 額度以專案計算，換金鑰後不必等舊專案重置
  ui.alert('已儲存。');
}

function menuCheck() {
  requireAdmin_();
  const props = PropertiesService.getScriptProperties();
  const ssFile = DriveApp.getFileById(SpreadsheetApp.getActiveSpreadsheet().getId());
  const sweep = props.getProperty('SWEEP_TRIGGER_ID');
  SpreadsheetApp.getUi().alert([
    '版本：' + APP_VERSION,
    'Gemini API 金鑰：' + (props.getProperty('GEMINI_API_KEY') ? '已設定' : '✗ 尚未設定'),
    'AI 模型：' + setting_('AI模型') + (secondModel_() ? '，第二模型：' + secondModel_() : ''),
    '本月估計費用：US$' + monthCost_().toFixed(2) + ' / ' + setting_('每月費用上限USD'),
    '試算表：' + (isPrivate_(ssFile) ? '私人' : '✗ 已分享給其他人，他們看得到題目與建議'),
    '檔案資料夾：' + (isPrivate_(rootFolder_()) ? '私人' : '✗ 已分享給其他人，請取消分享'),
    '背景工作：' + (ScriptApp.getProjectTriggers().some(function (t) { return t.getUniqueId() === sweep; }) ? '正常' : '✗ 請重新執行初始化'),
  ].join('\n'));
}

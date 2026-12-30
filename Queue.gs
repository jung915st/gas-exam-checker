/**
 * 背景工作佇列。每個工作分成幾步，每一步最多呼叫 AI 一次，做完就記錄進度，
 * 所以就算執行被中斷，下次也會從同一步繼續。
 */

const EXAM_STEPS = ['拆題與範圍', '錯字與語句', '錯字與語句（第二模型）', '試做題目', '試做題目（第二模型）', '排版與檢核', '複核建議', '複查上一版建議', '完成'];
/** 「（第二模型）」步驟對應的第一次步驟；其他步驟就是自己 */
function firstPass_(step) { return step.replace('（第二模型）', ''); }
const TEXTBOOK_STEPS = ['整理教材'];
const MAX_TRIES = 3;
/** AI 忙線或逾時：第 n 次失敗後等幾分鐘再試，全部用完才算失敗（合計約 5 小時） */
const BUSY_WAIT_MINUTES = [2, 5, 10, 20, 30, 30, 60, 60, 60];
/** 超過這個時間就不再開始新的一步，留時間給最長 AI_TIMEOUT_SECONDS 的呼叫 */
const START_BUDGET_MS = 40 * 1000;
const RUNNER_LEASE_MS = 7 * 60 * 1000;

/** 工作訊息以這個開頭，表示要拉長間隔再試 */
const BUSY_PREFIX = 'AI 忙線：';

const JOB = { WAIT: '等待', RUN: '執行中', DONE: '完成', FAIL: '失敗', CANCEL: '取消' };

function enqueue_(kind, targetId) {
  append_(SHEET.JOBS, {
    工作ID: newId_('J'), 種類: kind, 對象ID: targetId, 步驟: 0, 狀態: JOB.WAIT, 嘗試次數: 0, 更新時間: now_(), 訊息: '',
  });
}

function cancelJobs_(targetId) {
  where_(SHEET.JOBS, '對象ID', targetId).forEach(function (j) {
    if (j['狀態'] === JOB.WAIT || j['狀態'] === JOB.RUN) update_(SHEET.JOBS, j['工作ID'], { 狀態: JOB.CANCEL, 更新時間: now_() });
  });
}

/** 失敗過的工作要等間隔到了才再試；0 表示現在就可以做 */
function waitMs_(job) {
  return Math.max(aiWaitMs_(), busyWaitMs_(job));
}

function busyWaitMs_(job) {
  const tries = Number(job['嘗試次數']);
  if (!tries || job['訊息'].indexOf(BUSY_PREFIX) !== 0) return 0;
  const minutes = BUSY_WAIT_MINUTES[Math.min(tries, BUSY_WAIT_MINUTES.length) - 1];
  const last = new Date(job['更新時間'].replace(' ', 'T') + '+08:00').getTime();
  return Math.max(0, last + minutes * 60000 - Date.now());
}

/** 可以開始的第一個工作。同一份分派的教材還在整理時，考卷先等，否則無法比對範圍。 */
function nextJob_() {
  const jobs = rows_(SHEET.JOBS).filter(function (j) { return j['狀態'] === JOB.WAIT; });
  if (!jobs.length) return null;
  const books = {};
  const pending = {};
  rows_(SHEET.TEXTBOOKS).forEach(function (t) { books[t['教材ID']] = t['分派ID']; });
  jobs.forEach(function (j) { if (j['種類'] === '教材') pending[books[j['對象ID']]] = true; });
  return jobs.filter(function (j) {
    if (waitMs_(j) > 0) return false;
    return j['種類'] === '教材' || !pending[find_(SHEET.VERSIONS, j['對象ID'])['分派ID']];
  })[0] || null;
}

/** 顯示給檢查者看的目前進度 */
function jobStatus_(job) {
  if (!job || (job['狀態'] !== JOB.WAIT && job['狀態'] !== JOB.RUN)) return '';
  const step = (job['種類'] === '教材' ? TEXTBOOK_STEPS : EXAM_STEPS)[Number(job['步驟'])];
  const quota = aiWaitMs_();
  if (quota > 0) return step + '：AI 額度用完，' + Utilities.formatDate(new Date(Date.now() + quota), 'Asia/Taipei', 'M/d HH:mm') + ' 後自動繼續';
  return waitMs_(job) > 0 ? step + '：AI 忙線，稍後自動再試（已試 ' + job['嘗試次數'] + ' 次）' : step;
}

/** 一次性的觸發條件，讓上傳後很快開始；另有每 10 分鐘的固定觸發當保險 */
function wakeQueue_() {
  const props = PropertiesService.getScriptProperties();
  if (props.getProperty('WAKE_TRIGGER_ID')) return;
  const t = ScriptApp.newTrigger('runQueue').timeBased().after(1000).create();
  props.setProperty('WAKE_TRIGGER_ID', t.getUniqueId());
}

function clearWakeTrigger_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('WAKE_TRIGGER_ID');
  if (!id) return;
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getUniqueId() === id) ScriptApp.deleteTrigger(t); });
  props.deleteProperty('WAKE_TRIGGER_ID');
}

function installSweeper_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('SWEEP_TRIGGER_ID');
  const alive = id && ScriptApp.getProjectTriggers().some(function (t) { return t.getUniqueId() === id; });
  if (alive) return;
  const t = ScriptApp.newTrigger('runQueue').timeBased().everyMinutes(10).create();
  props.setProperty('SWEEP_TRIGGER_ID', t.getUniqueId());
}

/** 觸發條件進入點。也可能被網頁呼叫，所以非管理者一律拒絕。 */
function runQueue() {
  const caller = currentEmail_();
  if (caller && !isAdmin_(caller)) throw new Error('沒有權限');
  const props = PropertiesService.getScriptProperties();
  const started = Date.now();
  const mine = withLock_(function () {
    clearWakeTrigger_();
    if (Number(props.getProperty('RUNNER_UNTIL') || 0) > started) return false;
    props.setProperty('RUNNER_UNTIL', String(started + RUNNER_LEASE_MS));
    // 取得執行權時不會有別人在跑，仍標示「執行中」的是上次被中斷的工作
    where_(SHEET.JOBS, '狀態', JOB.RUN).forEach(function (j) { retryOrFail_(j, new Error('上次執行被中斷')); });
    return true;
  });
  if (!mine) return;
  let more = false;
  try {
    while (true) {
      const job = withLock_(function () {
        const next = nextJob_();
        if (!next || Date.now() - started > START_BUDGET_MS) { more = !!next; return null; }
        update_(SHEET.JOBS, next['工作ID'], { 狀態: JOB.RUN, 更新時間: now_() });
        return next;
      });
      if (!job) break;
      runStep_(job);
    }
  } finally {
    withLock_(function () {
      props.deleteProperty('RUNNER_UNTIL');
      if (more) wakeQueue_();
    });
  }
}

function runStep_(job) {
  const id = job['工作ID'];
  const steps = job['種類'] === '教材' ? TEXTBOOK_STEPS : EXAM_STEPS;
  const step = Number(job['步驟']);
  const options = stepOptions_(aiOptions_(), job['對象ID'], steps[step]);
  if (!options.length) return withLock_(function () { update_(SHEET.JOBS, id, { 狀態: JOB.WAIT }); });
  // 忙線重試時輪流換模型；整理教材頁數多但不需深入推理，用 low 才不會逾時
  const ai = options[Number(job['嘗試次數']) % options.length];
  ai.thinking = job['種類'] === '教材' ? 'low' : setting_('思考程度');
  try {
    // apply 在鎖內寫入結果，這時才確認工作沒有因為教師上傳新版而取消
    const apply = job['種類'] === '教材' ? textbookStep_(job['對象ID'], ai) : examStep_(job['對象ID'], steps[step], ai);
    withLock_(function () {
      if (find_(SHEET.JOBS, id)['狀態'] !== JOB.RUN) return;
      apply();
      const last = step === steps.length - 1;
      update_(SHEET.JOBS, id, { 步驟: last ? step : step + 1, 狀態: last ? JOB.DONE : JOB.WAIT, 嘗試次數: 0, 更新時間: now_(), 訊息: '' });
    });
  } catch (e) {
    withLock_(function () {
      const cur = find_(SHEET.JOBS, id);
      if (e.skip) skipAi_(e.skip);
      if (cur['狀態'] !== JOB.RUN) return;
      // 額度用完或模型不能用不算失敗，馬上改用下一個可用的模型
      if (e.skip) update_(SHEET.JOBS, id, { 狀態: JOB.WAIT, 訊息: '換模型：' + e.message });
      else retryOrFail_(cur, e);
    });
  }
}

function retryOrFail_(job, error) {
  const tries = Number(job['嘗試次數']) + 1;
  const failed = !!error.fatal || tries >= (error.busy ? BUSY_WAIT_MINUTES.length + 1 : MAX_TRIES);
  const message = (error.busy ? BUSY_PREFIX : '') + error.message;
  update_(SHEET.JOBS, job['工作ID'], { 狀態: failed ? JOB.FAIL : JOB.WAIT, 嘗試次數: tries, 更新時間: now_(), 訊息: message });
  if (!failed) return;
  if (job['種類'] === '教材') {
    update_(SHEET.TEXTBOOKS, job['對象ID'], { 狀態: '失敗', 說明: message });
  } else {
    setVersionStatus_(job['對象ID'], STATUS.FAILED, message);
  }
}

function setVersionStatus_(versionId, status, note) {
  update_(SHEET.VERSIONS, versionId, { 狀態: status, 說明: note || '' });
  update_(SHEET.ASSIGNMENTS, find_(SHEET.VERSIONS, versionId)['分派ID'], { 狀態: status });
}

// ---------- 各步驟：回傳一個在鎖內執行的寫入函式 ----------
function textbookStep_(textbookId, ai) {
  const t = find_(SHEET.TEXTBOOKS, textbookId);
  const a = find_(SHEET.ASSIGNMENTS, t['分派ID']);
  const units = unitsOf_(a['分派ID']);
  const names = units.map(function (u) { return u.name; });
  const file = DriveApp.getFileById(t['檔案ID']);
  const pdf = t['類型'] === 'docx' ? docxToPdf_(file) : file.getBlob();
  const out = callGemini_(textbookId, '整理教材', digestPrompt_(a, units), pdfParts_(pdf), digestSchema_(), ai);
  return function () {
    deleteWhere_(SHEET.DIGESTS, '教材ID', textbookId);
    append_(SHEET.DIGESTS, out.units.map(function (u) {
      return {
        教材ID: textbookId, 分派ID: a['分派ID'], 單元名稱: u.unit, 在範圍內: names.indexOf(u.unit) >= 0 ? '是' : '否',
        學習重點: u.points.join('；'), 關鍵字詞: u.keywords.join('、'), 頁碼: u.pages,
      };
    }));
    const hit = out.units.filter(function (u) { return names.indexOf(u.unit) >= 0; }).length;
    update_(SHEET.TEXTBOOKS, textbookId, { 狀態: '完成', 說明: '整理出 ' + out.units.length + ' 個單元，其中 ' + hit + ' 個在評量範圍內' });
  };
}

function examStep_(versionId, step, ai) {
  const v = find_(SHEET.VERSIONS, versionId);
  const a = find_(SHEET.ASSIGNMENTS, v['分派ID']);
  const units = unitsOf_(a['分派ID']);
  const levels = SUBJECTS[a['科目']];
  const threshold = settingNumber_('配分差距門檻');

  const stats = v['docx統計'] ? JSON.parse(v['docx統計']) : null;
  const media = function () { return pageParts_(loadPages_(v)); };
  const examText = function () {
    return v['類型'] === 'docx' ? docxText_(docxPart_(DriveApp.getFileById(v['檔案ID']).getBlob(), 'word/document.xml')) : '';
  };

  const pass = firstPass_(step);
  if (pass !== step && !secondModel_()) return function () {};

  if (step === '拆題與範圍') {
    const digests = where_(SHEET.DIGESTS, '分派ID', a['分派ID']);
    const out = callGemini_(versionId, step, extractPrompt_(a, units, levels, digests), media(), extractSchema_(units, levels), ai);
    const qs = normalizeQuestions_(out.questions, units, levels, digests);
    if (!qs.length) throw new Error('AI 沒有讀到任何題目，請確認檔案內容');
    const bp = blueprint_(units, qs, levels, threshold);
    const found = computedFindings_(bp, qs, threshold).concat(docxFindings_(stats, settingNumber_('最小字級')));
    if (!digests.length) found.push(finding_('範圍', '參考', '這個科目還沒有整理好的教材，無法比對評量範圍', { suggestion: '上傳教材後請重新檢查' }));
    return function () {
      clearResults_(versionId);
      append_(SHEET.QUESTIONS, qs.map(function (q) {
        return {
          版本ID: versionId, 大題: q.section, 題號: q.no, 題型: q.type, 題目摘要: q.text, 配分: q.points, 單元: q.unit,
          認知層次: q.level, 範圍判定: q.scope, 教材依據: q.evidence, 理由: q.reason, 刻意出錯題: q.intentionalError ? '是' : '',
        };
      }));
      appendFindings_(versionId, found);
      const allMarked = qs.every(function (q) { return q.points > 0; });
      const c = CHECKLIST.filter(function (x) { return x.by === 'auto'; })[0];
      append_(SHEET.CHECKLIST, {
        版本ID: versionId, 項次: c.id, 項目: c.text, 檢查方式: '系統計算', 說明: '各題配分加總 ' + bp.total.actual + ' 分',
        結果: allMarked ? (Math.abs(bp.total.actual - 100) <= 0.05 ? '完全做到' : '沒有做到') : '無法判斷',
      });
      appendSelfCheck_(versionId, v['自我檢核']);
    };
  }

  if (pass === '錯字與語句') {
    const intentional = where_(SHEET.QUESTIONS, '版本ID', versionId)
      .filter(function (q) { return q['刻意出錯題'] === '是'; }).map(function (q) { return q['題號']; });
    const out = callGemini_(versionId, step, languagePrompt_(a, intentional), media(), languageSchema_(), ai);
    const found = verifyQuotes_(out.findings, examText());
    return function () { appendFindings_(versionId, found); };
  }

  if (pass === '試做題目') {
    const out = callGemini_(versionId, step, solvePrompt_(a, questionsOf_(versionId)), media(), solveSchema_(), ai);
    const found = verifyQuotes_(out.answers.filter(function (x) { return ANSWER_ISSUES[x.issue]; }).map(function (x) {
      return finding_('答案爭議', ANSWER_ISSUES[x.issue], x.issue + '：' + x.problem,
        { no: x.no, original: x.original, suggestion: x.suggestion, confidence: x.confidence });
    }), examText());
    return function () { appendFindings_(versionId, found); };
  }

  if (step === '排版與檢核') {
    const session = find_(SHEET.SESSIONS, a['場次ID']);
    const bp = blueprint_(units, questionsOf_(versionId), levels, threshold);
    const out = callGemini_(versionId, step, layoutPrompt_(a, session, bp, stats), media(), layoutSchema_(), ai);
    return function () {
      append_(SHEET.CHECKLIST, CHECKLIST.filter(function (c) { return c.by === 'ai'; }).map(function (c) {
        const r = out.checklist.filter(function (x) { return x.id === c.id; })[0];
        return { 版本ID: versionId, 項次: c.id, 項目: c.text, 結果: r ? r.result : '無法判斷', 說明: r ? r.note : 'AI 沒有回答這一項', 檢查方式: 'AI 初判' };
      }));
      const known = where_(SHEET.FINDINGS, '版本ID', versionId).filter(isSplit_).map(function (f) { return f['題號']; });
      appendFindings_(versionId, out.findings.filter(function (f) { return !isWrongHeaderFix_(f, session); }).concat(breakFindings_(out.breaks, known)));
    };
  }

  if (step === '複核建議') {
    // 範圍與配分由系統計算，不需要 AI 複核；有原文的配分意見是 AI 提的，要複核並找出重複
    const list = where_(SHEET.FINDINGS, '版本ID', versionId).filter(function (f) { return f['類別'] !== '範圍' && (f['類別'] !== '配分' || f['原文']); });
    const dropped = dropped_(v);
    const ids = list.map(function (f) { return f['建議ID']; });
    const out = list.length ? callGemini_(versionId, step, reviewPrompt_(a, find_(SHEET.SESSIONS, a['場次ID']), list, dropped), media(), reviewSchema_(), ai) : null;
    return function () {
      where_(SHEET.FINDINGS, '版本ID', versionId).forEach(function (f) {
        const d = ids.indexOf(f['建議ID']) < 0 && sameDropped_(f, dropped);
        if (d) update_(SHEET.FINDINGS, f['建議ID'], { AI複核: droppedNote_(d) });
      });
      list.forEach(function (f, i) {
        const r = out.reviews.filter(function (x) { return x.id === i + 1; })[0] || { verdict: '不確定', reason: 'AI 沒有回答這一項' };
        const same = out.reviews.filter(function (x) { return x.id === r.duplicateOf && x.id < i + 1 && x.verdict !== '不成立'; })[0];
        const patch = same ? { AI複核: '不成立：和另一項建議重複（' + (list[same.id - 1]['題號'] || '整份') + '）' } : { AI複核: r.verdict + '：' + r.reason };
        const old = dropped[r.droppedAs - 1];
        if (!same && r.verdict !== '不成立' && old && sameSection_(f, old)) patch['AI複核'] = droppedNote_(old);
        if (r.verdict === '不確定') {
          patch['把握程度'] = '低';
          if (f['重要性'] === '必改') patch['重要性'] = '建議';
        }
        update_(SHEET.FINDINGS, f['建議ID'], patch);
      });
    };
  }

  if (step === '複查上一版建議') {
    const prev = previousSent_(v);
    const old = prev ? sentFindings_(prev['版本ID']) : [];
    if (!old.length) return function () {};
    const current = where_(SHEET.FINDINGS, '版本ID', versionId).filter(function (f) { return !isRejected_(f) || isDropNote_(f); });
    const out = callGemini_(versionId, step, followUpPrompt_(a, old, current), media(), followUpSchema_(), ai);
    return function () { applyFollowUp_(versionId, old, current, out.items, dropped_(v)); };
  }

  if (step === '完成') {
    return function () {
      reconcileChecklist_(versionId, units);
      setVersionStatus_(versionId, STATUS.REVIEW, '');
      notify_(ownerEmail_(), a, '考卷檢查完成', '的考卷已檢查完成，請到網頁確認建議。');
    };
  }
  throw fatal_('未知的步驟 ' + step);
}

function clearResults_(versionId) {
  where_(SHEET.FINDINGS, '版本ID', versionId).filter(function (f) { return f['檢查者確認'] === CONFIRM.DROP; })
    .forEach(function (f) { update_(SHEET.FINDINGS, f['建議ID'], { 版本ID: versionId + OLD_RUN }); });
  [SHEET.QUESTIONS, SHEET.FINDINGS, SHEET.CHECKLIST].forEach(function (s) { deleteWhere_(s, '版本ID', versionId); });
}

function appendFindings_(versionId, list) {
  append_(SHEET.FINDINGS, list.map(function (f) {
    return {
      建議ID: newId_('F'), 版本ID: versionId, 題號: f.no, 類別: f.category, 重要性: f.severity, 原文: f.original,
      問題說明: f.problem, 建議改法: f.suggestion, 教材依據: f.evidence || '', 把握程度: f.confidence, 檢查者確認: '待確認',
    };
  }));
}

/** AI 複核認為不成立、檢查者也還沒有採用 */
function isRejected_(f) { return f['檢查者確認'] === CONFIRM.PENDING && f['AI複核'].indexOf('不成立') === 0; }

/** 讓檢核表和建議清單一致：AI 分兩次作答，可能一邊列出錯字、一邊又評為完全做到 */
function reconcileChecklist_(versionId, units) {
  const found = where_(SHEET.FINDINGS, '版本ID', versionId).filter(function (f) { return !isRejected_(f) && f['重要性'] !== '參考'; });
  const rows = where_(SHEET.CHECKLIST, '版本ID', versionId);
  rows.forEach(function (c) {
    if (c['檢查方式'] !== 'AI 初判') return;
    const id = Number(c['項次']);
    if (id === 2 && !units.some(function (u) { return u.periods > 0; })) {
      Object.assign(c, { 結果: '無法判斷', 說明: '沒有填授課節數，無法比對教材比例' });
    }
    const hits = found.filter(function (f) {
      return id === 17 ? isSplit_(f) : (CHECKLIST_LINKS[id] || []).indexOf(f['類別']) >= 0;
    });
    if (hits.length && c['結果'] === '完全做到') {
      Object.assign(c, { 結果: '部分做到', 說明: '有 ' + hits.length + ' 項建議：' + hits.map(function (f) { return f['題號'] || '整份'; }).join('、') });
    }
  });
  deleteWhere_(SHEET.CHECKLIST, '版本ID', versionId);
  append_(SHEET.CHECKLIST, rows);
}

function appendSelfCheck_(versionId, json) {
  const self = json ? JSON.parse(json) : {};
  append_(SHEET.CHECKLIST, CHECKLIST.filter(function (c) { return c.by === 'self'; }).map(function (c) {
    return { 版本ID: versionId, 項次: c.id, 項目: c.text, 結果: self[c.id] || '無法判斷', 說明: c.id === 19 ? (self.note || '') : '', 檢查方式: '教師自評' };
  }));
}

function unitsOf_(assignmentId) {
  return where_(SHEET.UNITS, '分派ID', assignmentId)
    .sort(function (a, b) { return Number(a['順序']) - Number(b['順序']); })
    .map(function (u) { return { name: u['單元名稱'], periods: Number(u['授課節數']) || 0 }; });
}

function questionsOf_(versionId) {
  return where_(SHEET.QUESTIONS, '版本ID', versionId).map(function (q) {
    return {
      section: q['大題'], no: q['題號'], type: q['題型'], text: q['題目摘要'], points: Number(q['配分']) || 0, unit: q['單元'],
      level: q['認知層次'], scope: q['範圍判定'], evidence: q['教材依據'], reason: q['理由'], intentionalError: q['刻意出錯題'] === '是',
    };
  });
}

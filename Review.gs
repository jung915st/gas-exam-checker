/** 檢查者確認、教師回覆、送出與定稿 */

function isSent_(f) { return f['檢查者確認'] === CONFIRM.KEEP || f['檢查者確認'] === CONFIRM.EDIT; }

/** 檢查者保留的建議；是否已經給教師看，由考卷狀態決定 */
function sentFindings_(versionId) {
  return where_(SHEET.FINDINGS, '版本ID', versionId).filter(isSent_)
    .sort(function (x, y) { return SEVERITIES.indexOf(x['重要性']) - SEVERITIES.indexOf(y['重要性']); });
}

/** 教師與檢查者都看得到的欄位 */
function findingView_(f) {
  return {
    id: f['建議ID'], no: f['題號'], category: f['類別'], severity: f['重要性'], original: f['原文'], problem: f['問題說明'],
    suggestion: f['建議改法'], evidence: f['教材依據'], reply: f['教師回覆'], reason: f['理由'], followUp: f['複查結果'],
  };
}

/** 這一版之前，最近一次送給教師的版本 */
function previousSent_(v) {
  return where_(SHEET.VERSIONS, '分派ID', v['分派ID'])
    .filter(function (x) { return x['送出時間'] && Number(x['版次']) < Number(v['版次']); }).pop() || null;
}

/** 重新檢查會清掉這一版的結果，檢查者刪除過的建議改記在「版本ID＋這個字尾」下面保留 */
const OLD_RUN = '#舊';

/** 檢查者在這份考卷（含先前各版）刪除過的建議；後來又改為採用的不算 */
function dropped_(v) {
  const no = {};
  where_(SHEET.VERSIONS, '分派ID', v['分派ID']).forEach(function (x) { no[x['版本ID']] = x['版次']; });
  const all = rows_(SHEET.FINDINGS).filter(function (f) { return no[f['版本ID'].replace(OLD_RUN, '')]; });
  return all.filter(function (f) {
    return f['檢查者確認'] === CONFIRM.DROP && !all.some(function (x) { return isSent_(x) && x['AI複核'].indexOf(f['建議ID']) >= 0; });
  }).slice(-60).map(function (f) { return Object.assign(f, { 版次: no[f['版本ID'].replace(OLD_RUN, '')] }); });
}

/** 寫進「AI複核」的排除理由；附上被刪除那一項的 ID，檢查者改為採用時才知道是哪一項 */
function droppedNote_(d) { return '不成立：檢查者在第 ' + d['版次'] + ' 版刪除過同樣的建議（' + d['建議ID'] + '）'; }
function isDropNote_(f) { return f['AI複核'].indexOf('不成立：檢查者在第 ') === 0; }
/** 給檢查者看的文字不顯示 ID */
function reviewText_(f) { return f['AI複核'].replace(/（F-[0-9a-z]+）/g, ''); }

/** 不經 AI 複核的建議（範圍、系統計算的配分、上一版沒改善）用文字比對，找出刪除過的同一項 */
function sameDropped_(f, dropped) {
  return dropped.filter(function (d) {
    if (d['類別'] !== f['類別'] || d['重要性'] !== f['重要性'] || d['題號'] !== f['題號']) return false;
    if (d['問題說明'] === f['問題說明'] && d['原文'] === f['原文']) return true;
    // 範圍的理由由 AI 撰寫，每次措辭不同，同一題的原文開頭相同就算同一項
    const head = squash_(f['原文']).slice(0, 6);
    return f['類別'] === '範圍' && !!head && squash_(d['原文']).slice(0, 6) === head;
  })[0] || null;
}

/** AI 認為相同時，再確認是同一大題，避免把別題的問題當成刪除過的 */
function sameSection_(a, b) {
  const key = function (f) {
    const m = /^第?([一二三四五六七八九十]+|\d+)/.exec(f['題號']);
    if (!m) return f['題號'];
    const n = '一二三四五六七八九'.indexOf(m[1][m[1].length - 1]) + 1;
    return /\d/.test(m[1]) ? Number(m[1]) : m[1].indexOf('十') < 0 ? n : (m[1].indexOf('十') ? '一二三四五六七八九'.indexOf(m[1][0]) + 1 : 1) * 10 + n;
  };
  return key(a) === key(b);
}

/** 寫入上一版建議的複查結果；教師說已修正但其實沒改善的，列入這一版讓檢查者決定 */
function applyFollowUp_(versionId, old, current, items, dropped) {
  const again = [];
  old.forEach(function (f, i) {
    const r = items.filter(function (x) { return x.id === i + 1; })[0] || { result: '無法判斷', note: 'AI 沒有回答這一項' };
    const hit = current[r.coveredBy - 1];
    update_(SHEET.FINDINGS, f['建議ID'], { 複查結果: r.result + '：' + r.note });
    if (hit && f['教師回覆'] === REPLY.DECLINED) {
      update_(SHEET.FINDINGS, hit['建議ID'], { AI複核: hit['AI複核'] + '　上一版已提過，教師回覆不修正：' + f['理由'] });
    }
    if (hit || r.result !== '未改善' || f['教師回覆'] === REPLY.DECLINED) return;
    again.push(finding_(f['類別'], f['重要性'], '上一版的建議沒有改善：' + f['問題說明'],
      { no: f['題號'], original: f['原文'], suggestion: f['建議改法'], evidence: f['教材依據'], confidence: '中' }));
  });
  // 檢查者已經刪除過的，不再因為「上一版沒有改善」而列出
  appendFindings_(versionId, again.filter(function (f) {
    return !sameDropped_({ 類別: f.category, 重要性: f.severity, 題號: f.no, 原文: f.original, 問題說明: f.problem }, dropped);
  }));
}

/** 檢查者正在確認的最新一版 */
function requireReview_(versionId) {
  const v = find_(SHEET.VERSIONS, String(versionId || ''));
  if (!v) throw new Error('找不到這份考卷');
  if (v['狀態'] !== STATUS.REVIEW) throw new Error('考卷目前是「' + v['狀態'] + '」，不能修改建議，請重新整理');
  return v;
}

/**
 * 檢查者保留、修改、刪除或新增一項建議。
 * input：{ versionId, id, confirm }；confirm 是「修改」或新增（沒有 id）時，另附建議內容。
 */
function apiSaveFinding(input) {
  const email = requireAdmin_();
  const confirm = String(input.confirm || '');
  if ([CONFIRM.KEEP, CONFIRM.EDIT, CONFIRM.DROP].indexOf(confirm) < 0) throw new Error('不明的動作');
  const patch = { 檢查者確認: confirm, 教師回覆: '', 理由: '' };
  if (confirm === CONFIRM.EDIT || !input.id) {
    const text = function (k) { return String(input[k] || '').trim().slice(0, 2000); };
    if (SEVERITIES.indexOf(input.severity) < 0) throw new Error('請選重要性');
    if (['範圍'].concat(FINDING_CATEGORIES).indexOf(input.category) < 0) throw new Error('請選類別');
    if (!text('problem')) throw new Error('請填問題說明');
    Object.assign(patch, { 題號: text('no'), 類別: input.category, 重要性: input.severity, 原文: text('original'), 問題說明: text('problem'), 建議改法: text('suggestion') });
  }
  return withLock_(function () {
    const v = requireReview_(input.versionId);
    let id = input.id;
    if (id) {
      const f = find_(SHEET.FINDINGS, String(id));
      if (!f || f['版本ID'] !== v['版本ID']) throw new Error('找不到這項建議，請重新整理');
      update_(SHEET.FINDINGS, id, patch);
    } else {
      id = newId_('F');
      append_(SHEET.FINDINGS, Object.assign({ 建議ID: id, 版本ID: v['版本ID'], 把握程度: '高', AI複核: '檢查者新增' }, patch, { 檢查者確認: CONFIRM.KEEP }));
    }
    log_(email, '確認建議', id, input.id ? confirm : '新增');
    return id;
  });
}

/** 還沒確認的建議全部保留 */
function apiKeepAll(versionId) {
  const email = requireAdmin_();
  withLock_(function () {
    const v = requireReview_(versionId);
    const list = pendingFindings_(v['版本ID']);
    list.forEach(function (f) { update_(SHEET.FINDINGS, f['建議ID'], { 檢查者確認: CONFIRM.KEEP }); });
    log_(email, '確認建議', v['版本ID'], '其餘 ' + list.length + ' 項全部保留');
  });
}

function pendingFindings_(versionId) {
  return where_(SHEET.FINDINGS, '版本ID', versionId).filter(function (f) { return f['檢查者確認'] === CONFIRM.PENDING && !isRejected_(f); });
}

/**
 * 檢查者決定考卷的下一步，回傳需要讓檢查者知道的警告（沒有就是空字串）。
 * send＝送給教師；finalize＝定稿；recall＝收回或解除定稿，回到待確認
 */
function apiExamAction(versionId, action) {
  const email = requireAdmin_();
  const names = { send: '送給教師', finalize: '定稿', recall: '收回' };
  if (!names[action]) throw new Error('不明的動作');
  const from = { send: [STATUS.REVIEW], finalize: [STATUS.REVIEW, STATUS.FIXING], recall: [STATUS.FIXING, STATUS.FINAL] }[action];
  const a = withLock_(function () {
    const v = find_(SHEET.VERSIONS, String(versionId || ''));
    if (!v) throw new Error('找不到這份考卷');
    if (from.indexOf(v['狀態']) < 0) throw new Error('考卷目前是「' + v['狀態'] + '」，不能' + names[action] + '，請重新整理');
    if (action !== 'recall') {
      const pending = pendingFindings_(v['版本ID']).length;
      if (pending) throw new Error('還有 ' + pending + ' 項建議沒有確認');
    }
    if (action === 'send' && !sentFindings_(v['版本ID']).length) throw new Error('沒有要給教師的建議，可以直接定稿');
    setVersionStatus_(v['版本ID'], { send: STATUS.FIXING, finalize: STATUS.FINAL, recall: STATUS.REVIEW }[action], '');
    update_(SHEET.VERSIONS, v['版本ID'], { 送出時間: action === 'recall' ? '' : (v['送出時間'] || now_()) });
    log_(email, names[action], v['版本ID'], '');
    return find_(SHEET.ASSIGNMENTS, v['分派ID']);
  });
  const warnings = [];
  try {
    updateReport_(a['分派ID']);
  } catch (e) {
    warnings.push('修改建議試算表沒有更新：' + e.message);
  }
  const teacher = normalizeAccount_(a['命題教師帳號']);
  let mailed = true;
  if (action === 'send') mailed = notify_(teacher, a, '考卷修改建議', '的考卷有修改建議，請到網頁逐項回覆，並上傳修正版。');
  if (action === 'finalize') mailed = notify_(teacher, a, '考卷已定稿', '的考卷已定稿，不用再上傳。如果還要修改，請聯絡檢查者。');
  if (!mailed) warnings.push('通知信沒有寄出，請自行通知命題教師');
  return warnings.join('。');
}

/** 命題教師儲存回覆，可以分次儲存。replies：[{ id, reply, reason }] */
function apiSaveReplies(versionId, replies) {
  const email = requireUser_();
  const list = Array.isArray(replies) ? replies.slice(0, 500) : [];
  const done = withLock_(function () {
    const v = find_(SHEET.VERSIONS, String(versionId || ''));
    if (!v) throw new Error('找不到這份考卷');
    const a = requireAssignment_(v['分派ID'], email);
    if (v['狀態'] !== STATUS.FIXING) throw new Error('這份考卷目前不能回覆，請重新整理');
    const sent = sentFindings_(v['版本ID']);
    list.forEach(function (r) {
      const f = sent.filter(function (x) { return x['建議ID'] === r.id; })[0];
      if (!f) throw new Error('建議已經更新，請重新整理');
      const reason = String(r.reason || '').trim().slice(0, 1000);
      if ([REPLY.FIXED, REPLY.DECLINED].indexOf(r.reply) < 0) throw new Error('請選「已修正」或「不修正」');
      if (r.reply === REPLY.DECLINED && !reason) throw new Error('「不修正」請填理由：' + (f['題號'] || '整份'));
      if (f['教師回覆'] === r.reply && f['理由'] === reason) return;
      update_(SHEET.FINDINGS, f['建議ID'], { 教師回覆: r.reply, 理由: reason });
      Object.assign(f, { 教師回覆: r.reply });
    });
    log_(email, '回覆建議', v['版本ID'], list.length + ' 項');
    // 全部都不修正就不會有新版，要直接通知檢查者；有修正的等新版檢查完成才通知
    return { a: a, declined: sent.every(function (f) { return f['教師回覆'] === REPLY.DECLINED; }) };
  });
  try {
    updateReport_(done.a['分派ID']);
  } catch (e) {
    console.warn('修改建議試算表沒有更新：' + e.message);
  }
  if (done.declined) notify_(ownerEmail_(), done.a, '教師已回覆', '的命題教師已回覆，全部都不修正，請到網頁查看理由。');
  return { declined: done.declined };
}

/** 通知信不含題目內容。寄信失敗不影響作業，回傳是否寄出。 */
function notify_(to, a, title, text) {
  const exam = a['年級'] + '年級' + a['科目'];
  try {
    MailApp.sendEmail(to, title + '：' + exam, exam + text + '\n\n定期評量試卷檢查系統\n' + webUrl_());
    return true;
  } catch (e) {
    console.warn('通知信寄送失敗：' + e.message);
    return false;
  }
}

/** 含學校網域的網址；同時登入多個 Google 帳號時，不含網域的網址會打不開 */
function webUrl_() {
  try {
    return String(ScriptApp.getService().getUrl() || '').replace('/macros/s/', '/a/macros/' + SCHOOL_DOMAIN + '/s/');
  } catch (e) {
    return '';
  }
}

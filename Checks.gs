/** 不需要 AI 的計算，全部是純函式 */

function round1_(n) { return Math.round(n * 10) / 10; }

/** 理想配分 = 單元授課節數 ÷ 總節數 × 100；沒有填節數時不計算 */
function idealPoints_(units) {
  const total = units.reduce(function (s, u) { return s + (Number(u.periods) || 0); }, 0);
  return units.map(function (u) { return total > 0 ? round1_((Number(u.periods) || 0) / total * 100) : null; });
}

/**
 * 雙向細目表
 * units: [{name, periods}]，questions: [{unit, level, points}]
 */
function blueprint_(units, questions, levels, threshold) {
  const ideal = idealPoints_(units);
  const names = units.map(function (u) { return u.name; });
  function makeRow(name, periods, idealValue) {
    const row = { unit: name, periods: periods, ideal: idealValue, actual: 0, count: 0, diff: null, warn: false, levels: {} };
    levels.forEach(function (l) { row.levels[l] = { points: 0, count: 0 }; });
    return row;
  }
  const rows = units.map(function (u, i) { return makeRow(u.name, Number(u.periods) || 0, ideal[i]); });
  const none = makeRow(UNIT_NONE, 0, null);
  const total = makeRow('合計', units.reduce(function (s, u) { return s + (Number(u.periods) || 0); }, 0), null);
  questions.forEach(function (q) {
    const i = names.indexOf(q.unit);
    const points = Number(q.points) || 0;
    [i < 0 ? none : rows[i], total].forEach(function (r) {
      r.actual = round1_(r.actual + points);
      r.count += 1;
      if (r.levels[q.level]) {
        r.levels[q.level].points = round1_(r.levels[q.level].points + points);
        r.levels[q.level].count += 1;
      }
    });
  });
  rows.forEach(function (r) {
    if (r.ideal === null) return;
    r.diff = round1_(r.actual - r.ideal);
    r.warn = Math.abs(r.diff) >= threshold;
  });
  if (none.count) rows.push(none);
  return { levels: levels, rows: rows, total: total };
}

function finding_(category, severity, problem, extra) {
  return Object.assign({
    no: '', category: category, severity: severity, original: '', problem: problem,
    suggestion: '', evidence: '', confidence: '高',
  }, extra || {});
}

/** 題目位置「頁-欄」 */
const PLACE = /^(\d+)-(\d+)$/;

/** 由計算得出的建議：總分、各單元配分差距、範圍、跨頁跨欄 */
function computedFindings_(bp, questions, threshold) {
  const out = [];
  const missing = questions.filter(function (q) { return !(Number(q.points) > 0); });
  if (missing.length) {
    out.push(finding_('配分', '建議', '有 ' + missing.length + ' 題讀不到配分，總分與細目表可能不準確',
      { no: missing.slice(0, 10).map(function (q) { return q.no; }).join('、'), suggestion: '請確認各大題都有標明每題配分', confidence: '中' }));
  } else if (Math.abs(bp.total.actual - 100) > 0.05) {
    out.push(finding_('配分', '必改', '各題配分加總為 ' + bp.total.actual + ' 分，不是 100 分',
      { suggestion: '請核對各大題的題數與每題配分', confidence: '中' }));
  }
  bp.rows.filter(function (r) { return r.warn; }).forEach(function (r) {
    out.push(finding_('配分', '建議',
      '「' + r.unit + '」實際配分 ' + r.actual + ' 分，依授課節數的理想配分是 ' + r.ideal + ' 分，相差 ' + (r.diff > 0 ? '+' : '') + r.diff + ' 分',
      { suggestion: r.diff > 0 ? '考慮減少這個單元的配分' : '考慮增加這個單元的配分',
        evidence: '門檻：相差 ' + threshold + ' 分以上', confidence: '中' }));
  });
  questions.forEach(function (q) {
    if (q.scope !== '疑似未教' && q.scope !== '教材無依據') return;
    out.push(finding_('範圍', q.scope === '疑似未教' ? '必改' : '建議',
      (q.scope === '疑似未教' ? '疑似用到評量範圍以外的單元：' : '在教材中找不到依據：') + (q.reason || ''),
      { no: q.no, original: q.text, evidence: q.evidence || '', suggestion: '請確認是否在本次評量範圍內', confidence: '中' }));
  });
  questions.forEach(function (q) {
    const from = PLACE.exec(q.start || '');
    const to = PLACE.exec(q.end || '');
    if (!from || !to || from[0] === to[0]) return;
    out.push(finding_('排版', '建議', '同一題' + (from[1] === to[1] ? '跨欄' : '跨頁') + '：從第 ' + from[1] + ' 頁第 ' + from[2] + ' 欄接到第 ' + to[1] + ' 頁第 ' + to[2] + ' 欄',
      { no: q.no, original: q.text, suggestion: '調整版面，讓題目和選項排在同一欄', confidence: '中' }));
  });
  const loose = questions.filter(function (q) { return q.unit === UNIT_NONE && q.scope === '無法判斷'; });
  if (loose.length && loose.length < questions.length) {
    out.push(finding_('範圍', '參考', '有 ' + loose.length + ' 題對不上評量範圍內的任何單元，可能是先前學過的內容，也可能超出範圍',
      { no: loose.map(function (q) { return q.no; }).join('、'), suggestion: '請確認學生已經學過', confidence: '中' }));
  }
  return out;
}

function isSplit_(f) { return /^同一題跨/.test(f['問題說明']); }

/** AI 逐一核對欄與欄交界的結果；known 是已經列出跨欄的題號 */
function breakFindings_(breaks, known) {
  const id = function (no) { return String(no).replace(/[、.．－]/g, '-'); };
  const seen = known.map(id);
  // 沒有小題號的是整個大題接續到下一欄，屬於正常排版
  return (breaks || []).filter(function (b) { return b.sameQuestion && /.-./.test(id(b.no)) && seen.indexOf(id(b.no)) < 0; }).map(function (b) {
    return finding_('排版', '建議', '同一題跨欄或跨頁：第 ' + b.page + ' 頁一欄結束在「' + b.columnEnd + '」，下一欄從「' + b.nextColumnStart + '」接續',
      { no: b.no, original: b.columnEnd, suggestion: '調整版面，讓題目和選項排在同一欄', confidence: '中' });
  });
}

/** 標頭已經有正確的評量名稱，AI 卻建議改成別的名稱（多半是把學年度改成它以為的現在年份） */
function isWrongHeaderFix_(f, session) {
  const name = squash_(session['名稱']);
  const to = squash_(f.suggestion);
  return f.category === '標頭' && squash_(f.original).indexOf(name) >= 0 && /\d學年/.test(to) && to.indexOf(name) < 0;
}

function docxFindings_(stats, minSize) {
  if (!stats || !stats.mainSize || stats.mainSize >= minSize) return [];
  return [finding_('排版', '參考', '主要字級是 ' + stats.mainSize + ' pt，小於設定的 ' + minSize + ' pt',
    { suggestion: '請依學生年段放大字級' })];
}

/** 只留文字，用來比對 AI 引用的原文是否真的在考卷裡 */
function squash_(s) {
  return String(s || '').normalize('NFKC').replace(/[\s_＿…\.。,，、:：;；"'“”‘’「」『』()（）]/g, '');
}

/** AI 引用的原文若在 docx 找不到，把握程度降為低並註明。PDF 沒有文字可比對時不處理。 */
function verifyQuotes_(findings, examText) {
  if (!examText) return findings;
  const hay = squash_(examText);
  return findings.map(function (f) {
    const needle = squash_(f.original);
    if (!needle || hay.indexOf(needle) >= 0) return f;
    return Object.assign({}, f, { confidence: '低', problem: f.problem + '（系統在考卷文字中比對不到這段原文，請人工確認）' });
  });
}

/** AI 回傳的逐題資料：單元與層次不在清單內就改成未對應／空白 */
/** 「（頁76）」「頁碼 115-130」「p.12」這類頁碼 */
const PAGE_TEXT = /[（(]?\s*(?:頁碼?|第(?=\s*\d+\s*[-–~～]?\s*\d*\s*頁)|\bp{1,2}\.?)\s*\d+(?:\s*[-–~～、,]\s*\d+)*\s*頁?\s*[）)]?/gi;

/**
 * 整理 AI 拆出的題目。AI 只看過整個單元的頁碼，寫出的單頁頁碼不可靠，
 * 所以去掉它寫的頁碼，改附教材重點裡的單元頁碼。
 */
function normalizeQuestions_(raw, units, levels, digests) {
  const names = units.map(function (u) { return u.name; });
  const pages = {};
  (digests || []).forEach(function (d) { pages[d['單元名稱']] = d['頁碼']; });
  return (raw || []).map(function (q) {
    const unit = names.indexOf(q.unit) >= 0 ? q.unit : UNIT_NONE;
    const evidence = String(q.evidence || '').replace(PAGE_TEXT, '').trim();
    return Object.assign({}, q, {
      unit: unit, evidence: pages[unit] ? evidence + '（單元頁碼 ' + pages[unit] + '）' : evidence,
      scope: unit === UNIT_NONE && q.scope === '範圍內' ? '無法判斷' : q.scope,
      no: String(q.no || ''), points: Number(q.points) > 0 ? Number(q.points) : 0,
      level: levels.indexOf(q.level) >= 0 ? q.level : '',
    });
  });
}

/** 單元文字框：每行「單元名稱,節數」 */
function parseUnits_(text) {
  const seen = {};
  const units = String(text || '').split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean).map(function (line) {
    const m = /^(.*?)[\s]*[,，\t][\s]*(\d+(?:\.\d+)?)[\s]*節?$/.exec(line);
    const name = (m ? m[1] : line).trim();
    if (!name) throw new Error('單元名稱空白：' + line);
    if (name === UNIT_NONE || name === '合計') throw new Error('單元名稱不能使用「' + name + '」');
    if (seen[name]) throw new Error('單元重複：' + name);
    seen[name] = true;
    return { name: name, periods: m ? Number(m[2]) : 0 };
  });
  if (!units.length) throw new Error('請至少填一個單元');
  const filled = units.filter(function (u) { return u.periods > 0; }).length;
  if (filled && filled !== units.length) throw new Error('授課節數請全部填寫，或全部留空');
  return units;
}

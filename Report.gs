/**
 * 每份考卷的修改建議試算表：放在檢查者的雲端硬碟，只分享給該份考卷的命題教師（檢視）。
 * 做法是產生 xlsx 再由雲端硬碟轉成 Google 試算表，所以不需要「存取所有試算表」的授權。
 */

const REPORT_COLUMNS = [
  ['編號', 6], ['版本', 6], ['題號', 10], ['類別', 12], ['重要性', 8], ['原文', 36], ['問題說明', 44], ['建議改法', 44],
  ['教材依據', 28], ['檢查者確認', 11], ['教師回覆', 10], ['理由', 28], ['複查結果', 32],
];

function reportUrl_(a) { return a['建議表ID'] ? 'https://docs.google.com/spreadsheets/d/' + a['建議表ID'] + '/edit' : ''; }

/** 第一次送給教師時建立，之後每次有變動就整份更新，連結不變 */
function updateReport_(assignmentId) {
  const a = find_(SHEET.ASSIGNMENTS, assignmentId);
  const session = find_(SHEET.SESSIONS, a['場次ID']);
  const versions = where_(SHEET.VERSIONS, '分派ID', assignmentId).filter(function (v) { return v['送出時間']; });
  if (!a['建議表ID'] && !versions.length) return;
  const rows = [];
  versions.forEach(function (v) {
    sentFindings_(v['版本ID']).forEach(function (f) {
      rows.push([rows.length + 1, '第 ' + v['版次'] + ' 版'].concat(REPORT_COLUMNS.slice(2).map(function (c) { return f[c[0]]; })));
    });
  });
  const info = [['評量', session['名稱']], ['考卷', a['年級'] + '年級' + a['科目']], ['狀態', a['狀態']], ['更新時間', now_()]]
    .concat(versions.map(function (v) { return ['第 ' + v['版次'] + ' 版', v['上傳時間'] + ' 上傳，' + v['送出時間'] + ' 送出建議']; }));
  const blob = xlsx_([
    { name: '修改建議', widths: REPORT_COLUMNS.map(function (c) { return c[1]; }), rows: [REPORT_COLUMNS.map(function (c) { return c[0]; })].concat(rows) },
    { name: '考卷資訊', widths: [14, 60], rows: [['項目', '內容']].concat(info) },
  ]);
  if (a['建議表ID']) {
    Drive.Files.update({}, a['建議表ID'], blob);
    return;
  }
  const name = safeName_(session['名稱'] + '_' + a['年級'] + '年級' + a['科目'] + '_修改建議');
  const file = DriveApp.getFileById(Drive.Files.create({ name: name, mimeType: MIME.GSHEET, parents: [subFolder_('修改建議').getId()] }, blob).id);
  try {
    lockDown_(file);
    const teacher = normalizeAccount_(a['命題教師帳號']);
    if (teacher !== ownerEmail_()) {
      Drive.Permissions.create({ type: 'user', role: 'reader', emailAddress: teacher }, file.getId(), { sendNotificationEmail: false });
    }
    withLock_(function () { update_(SHEET.ASSIGNMENTS, assignmentId, { 建議表ID: file.getId() }); });
  } catch (e) {
    file.setTrashed(true);
    throw e;
  }
}

// ---------- 最小的 xlsx（純文字儲存格，不會被當成公式） ----------
function xmlText_(v) {
  return String(v === null || v === undefined ? '' : v)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** sheets：[{ name, widths, rows }]，每個分頁第一列是標題 */
function xlsxParts_(sheets) {
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const pkg = 'http://schemas.openxmlformats.org/package/2006/';
  const type = 'application/vnd.openxmlformats-officedocument.spreadsheetml.';
  const each = function (fn) { return sheets.map(function (s, i) { return fn(s, i + 1); }).join(''); };
  const parts = {
    '[Content_Types].xml': head + '<Types xmlns="' + pkg + 'content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="' + type + 'sheet.main+xml"/>'
      + '<Override PartName="/xl/styles.xml" ContentType="' + type + 'styles+xml"/>'
      + each(function (s, n) { return '<Override PartName="/xl/worksheets/sheet' + n + '.xml" ContentType="' + type + 'worksheet+xml"/>'; }) + '</Types>',
    '_rels/.rels': head + '<Relationships xmlns="' + pkg + 'relationships"><Relationship Id="rId1" Type="' + rel + '/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    'xl/workbook.xml': head + '<workbook xmlns="' + main + '" xmlns:r="' + rel + '"><sheets>'
      + each(function (s, n) { return '<sheet name="' + xmlText_(s.name) + '" sheetId="' + n + '" r:id="rId' + n + '"/>'; }) + '</sheets></workbook>',
    'xl/_rels/workbook.xml.rels': head + '<Relationships xmlns="' + pkg + 'relationships">'
      + each(function (s, n) { return '<Relationship Id="rId' + n + '" Type="' + rel + '/worksheet" Target="worksheets/sheet' + n + '.xml"/>'; })
      + '<Relationship Id="rId' + (sheets.length + 1) + '" Type="' + rel + '/styles" Target="styles.xml"/></Relationships>',
    // 樣式 0：預設；1：標題；2：內容（文字格式、自動換行、靠上）
    'xl/styles.xml': head + '<styleSheet xmlns="' + main + '"><fonts count="2"><font><sz val="11"/><name val="Arial"/></font><font><b/><sz val="11"/><name val="Arial"/></font></fonts>'
      + '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE2EEFA"/></patternFill></fill></fills>'
      + '<borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
      + '<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
      + '<xf numFmtId="49" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyNumberFormat="1"/>'
      + '<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf></cellXfs></styleSheet>',
  };
  sheets.forEach(function (s, i) {
    parts['xl/worksheets/sheet' + (i + 1) + '.xml'] = head + '<worksheet xmlns="' + main + '"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
      + '<cols>' + s.widths.map(function (w, k) { return '<col min="' + (k + 1) + '" max="' + (k + 1) + '" width="' + w + '" customWidth="1"/>'; }).join('') + '</cols><sheetData>'
      + s.rows.map(function (r, k) {
        return '<row r="' + (k + 1) + '">' + r.map(function (v, c) {
          return '<c r="' + String.fromCharCode(65 + c) + (k + 1) + '" s="' + (k ? 2 : 1) + '" t="inlineStr"><is><t xml:space="preserve">' + xmlText_(v) + '</t></is></c>';
        }).join('') + '</row>';
      }).join('') + '</sheetData></worksheet>';
  });
  return parts;
}

function xlsx_(sheets) {
  const parts = xlsxParts_(sheets);
  return Utilities.zip(Object.keys(parts).map(function (n) { return Utilities.newBlob(parts[n], 'application/xml', n); }), 'report.xlsx').setContentType(MIME.XLSX);
}

/** 雲端硬碟檔案與 docx 處理 */

function rootFolder_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('ROOT_FOLDER_ID');
  if (id) return DriveApp.getFolderById(id);
  const folder = DriveApp.createFolder(ROOT_FOLDER_NAME);
  lockDown_(folder);
  props.setProperty('ROOT_FOLDER_ID', folder.getId());
  return folder;
}

function subFolder_(name) {
  const root = rootFolder_();
  const it = root.getFoldersByName(name);
  return it.hasNext() ? it.next() : root.createFolder(name);
}

/** 學校網域可能設定「新檔案預設全網域可檢視」，所以每個檔案都明確設為私人並再次確認。 */
function lockDown_(item) {
  item.setSharing(DriveApp.Access.PRIVATE, DriveApp.Permission.EDIT);
  if (!isPrivate_(item)) throw new Error('無法把檔案設為私人，已停止儲存');
}

function isPrivate_(item) {
  return item.getSharingAccess() === DriveApp.Access.PRIVATE
    && item.getEditors().length === 0 && item.getViewers().length === 0;
}

function saveFile_(folderName, name, blob) {
  const file = subFolder_(folderName).createFile(blob.setName(name));
  try {
    lockDown_(file);
  } catch (e) {
    file.setTrashed(true);
    throw e;
  }
  return file;
}

function safeName_(s) { return String(s || '').replace(/[\\\/:*?"<>|\r\n\t]/g, '_').slice(0, 120); }

/** 看檔案內容判斷類型，不相信副檔名或瀏覽器給的 MIME */
function detectType_(blob) {
  const b = blob.getBytes().slice(0, 4).map(function (x) { return x & 255; });
  if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return 'pdf';
  if (b[0] === 0x50 && b[1] === 0x4b && docxPart_(blob, 'word/document.xml') !== null) return 'docx';
  return '';
}

function docxPart_(blob, partName) {
  let parts;
  try {
    parts = Utilities.unzip(blob.copyBlob().setContentType('application/zip'));
  } catch (e) {
    return null;
  }
  const hit = parts.filter(function (p) { return p.getName() === partName; })[0];
  return hit ? hit.getDataAsString('UTF-8') : null;
}

function checkUpload_(blob, maxBytes) {
  if (!blob || typeof blob.getBytes !== 'function') throw new Error('沒有收到檔案，請重新選擇');
  const size = blob.getBytes().length;
  if (!size) throw new Error('檔案是空的，請重新選擇');
  if (size > maxBytes) throw new Error('檔案 ' + Math.ceil(size / MB) + ' MB，超過上限 ' + Math.floor(maxBytes / MB) + ' MB');
  const type = detectType_(blob);
  if (!type) throw new Error('只接受 PDF 或 docx。舊版 .doc 請先在 Word 另存成 PDF');
  return type;
}

/** docx → PDF：先轉成 Google 文件再匯出，暫存檔用完就刪 */
function docxToPdf_(file) {
  const temp = Drive.Files.create({
    name: '轉檔暫存', mimeType: MIME.GDOC, parents: [subFolder_('轉檔暫存').getId()],
  }, file.getBlob());
  const doc = DriveApp.getFileById(temp.id);
  try {
    return doc.getAs(MIME.PDF);
  } finally {
    doc.setTrashed(true);
  }
}

// ---------- docx 解析（純函式） ----------
function decodeXml_(s) {
  return s.replace(/&#x([0-9a-f]+);/gi, function (m, h) { return String.fromCodePoint(parseInt(h, 16)); })
    .replace(/&#(\d+);/g, function (m, d) { return String.fromCodePoint(Number(d)); })
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

/** 去掉文字方塊的重複備援內容與注音（ruby 的 rt），避免字數和原文比對失真 */
function cleanDocXml_(xml) {
  return xml.replace(/<mc:Fallback>[\s\S]*?<\/mc:Fallback>/g, '').replace(/<w:rt>[\s\S]*?<\/w:rt>/g, '');
}

function docxText_(xml) {
  return decodeXml_(cleanDocXml_(xml)
    .replace(/<\/w:p>/g, '\n').replace(/<w:(tab|br)\b[^>]*\/>/g, ' ')
    .replace(/<w:instrText[\s\S]*?<\/w:instrText>/g, '')
    .replace(/<[^>]+>/g, ''));
}

/** Google 轉檔時會遺失的內容；有這些內容的 docx 轉出來會缺分數、注音或圖，不能拿來檢查 */
function docxLosses_(xml) {
  const fields = (xml.match(/<w:instrText\b[^>]*>[^<]*<\/w:instrText>/g) || []).map(function (t) { return t.replace(/<[^>]+>/g, ''); }).join('');
  const out = [];
  if (/(^|[^a-z])eq\s*\\/i.test(decodeXml_(fields)) || /w:instr="\s*eq\s/i.test(xml) || /<m:oMath[\s>]/.test(xml)) out.push('方程式（分數、線段符號、圈號或注音）');
  if (/<w:object[\s>]/.test(xml)) out.push('內嵌圖形物件');
  return out;
}

function requireConvertible_(blob) {
  const lost = docxLosses_(docxPart_(blob, 'word/document.xml'));
  if (lost.length) throw new Error('這份 docx 含有' + lost.join('和') + '，轉檔時會遺失。請在 Word 按「另存新檔」選 PDF，再上傳 PDF');
}

function docDefaultSize_(stylesXml) {
  const d = /<w:docDefaults>[\s\S]*?<\/w:docDefaults>/.exec(stylesXml || '');
  const normal = /<w:style\b[^>]*w:default="1"[^>]*w:styleId="[^"]*"[^>]*>[\s\S]*?<\/w:style>/.exec(stylesXml || '');
  const n = normal && /<w:sz w:val="(\d+)"/.exec(normal[0]);
  const s = n || (d && /<w:sz w:val="(\d+)"/.exec(d[0]));
  return s ? Number(s[1]) / 2 : 10;
}

/** 依字數統計字級與中文字型 */
function docxStats_(xml, stylesXml) {
  const base = docDefaultSize_(stylesXml);
  const sizes = {}; const fonts = {};
  let total = 0;
  const re = /<w:r\b[^>]*>([\s\S]*?)<\/w:r>/g;
  const body = cleanDocXml_(xml);
  let m;
  while ((m = re.exec(body))) {
    const text = (m[1].match(/<w:t\b[^>]*>[^<]*<\/w:t>/g) || []).join('').replace(/<[^>]+>/g, '');
    const n = decodeXml_(text).replace(/\s/g, '').length;
    if (!n) continue;
    const sz = /<w:sz w:val="(\d+)"/.exec(m[1]);
    const font = /w:eastAsia="([^"]+)"/.exec(m[1]);
    const size = sz ? Number(sz[1]) / 2 : base;
    sizes[size] = (sizes[size] || 0) + n;
    if (font) fonts[font[1]] = (fonts[font[1]] || 0) + n;
    total += n;
  }
  const bySize = Object.keys(sizes).map(Number).sort(function (a, b) { return sizes[b] - sizes[a]; });
  return {
    chars: total,
    mainSize: bySize.length ? bySize[0] : null,
    minSize: bySize.length ? Math.min.apply(null, bySize) : null,
    fonts: Object.keys(fonts).sort(function (a, b) { return fonts[b] - fonts[a]; }).slice(0, 5),
  };
}

/** 考卷頁面影像存成一個 JSON 檔：[{ full, parts, wide }]，每張都是 base64 的 JPEG */
function savePages_(pages, name) {
  const jpeg = function (d) { return typeof d === 'string' && /^\/9j\/[A-Za-z0-9+/]+=*$/.test(d); };
  const ok = Array.isArray(pages) && pages.length > 0 && pages.every(function (p) {
    return p && jpeg(p.full) && Array.isArray(p.parts) && p.parts.length <= 2 && p.parts.every(jpeg);
  });
  if (!ok) throw new Error('頁面影像的格式不正確，請重新整理網頁再試一次');
  if (pages.length > MAX_EXAM_PAGES) throw new Error('考卷超過 ' + MAX_EXAM_PAGES + ' 頁，請確認是否選錯檔案');
  const json = JSON.stringify(pages.map(function (p) { return { full: p.full, parts: p.parts, wide: !!p.wide }; }));
  if (json.length > MAX_PAGES_BYTES) throw new Error('頁面影像太大，請確認檔案頁數');
  return saveFile_('考卷', safeName_(name) + '（頁面影像）.json', Utilities.newBlob(json, 'application/json'));
}

function loadPages_(v) {
  if (!v['頁面影像ID']) throw fatal_('還沒有頁面影像，請在檢查者網頁按「重新檢查」');
  return JSON.parse(DriveApp.getFileById(v['頁面影像ID']).getBlob().getDataAsString());
}

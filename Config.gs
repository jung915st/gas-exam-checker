/**
 * 定期評量試卷檢查系統（Google Apps Script 網頁應用程式，綁定在試算表上）
 *
 * Config.gs  常數與設定
 * Store.gs   試算表讀寫
 * Files.gs   雲端硬碟、docx 解析與轉檔
 * Checks.gs  不需要 AI 的計算（細目表、配分、原文比對）
 * Ai.gs      Gemini 呼叫、提示詞與輸出格式
 * Queue.gs   背景工作佇列
 * Review.gs  檢查者確認、教師回覆、送出與定稿
 * Report.gs  每份考卷的修改建議試算表
 * Code.gs    網頁進入點、權限檢查、試算表選單
 *
 * 注意：名稱結尾沒有底線的函式，任何能開啟網頁的人都能從瀏覽器呼叫，
 * 所以每一個都必須先呼叫 requireUser_()／requireAdmin_()。測試會檢查這件事。
 */

const APP_VERSION = '0.4.6';

const TZ = 'Asia/Taipei';
const SCHOOL_NAME = '臺中市北區立人國小';
/** 命題教師帳號只填名稱（沒有 @）時自動補上的學校網域 */
const SCHOOL_DOMAIN = 'mail.lres.tc.edu.tw';

const GRADES = ['一', '二', '三', '四', '五', '六'];
const LEVELS_GENERAL = ['記憶', '了解', '應用', '高層次'];
const LEVELS_MATH = ['程序知識', '概念理解', '應用解題'];
const SUBJECTS = {
  國語: LEVELS_GENERAL,
  數學: LEVELS_MATH,
  自然: LEVELS_GENERAL,
  社會: LEVELS_GENERAL,
  健康: LEVELS_GENERAL,
  英語: LEVELS_GENERAL,
};
const UNIT_NONE = '未對應';

const MB = 1024 * 1024;
const MAX_EXAM_BYTES = 20 * MB;
/** 考卷頁面影像；要在一次 AI 呼叫內送完 */
const MAX_EXAM_PAGES = 12;
const MAX_PAGES_BYTES = 20 * MB;
/** 教材以 base64 送給 AI 會變大約 1/3，而 UrlFetch 每次最多送 50 MB */
const MAX_TEXTBOOK_BYTES = 35 * MB;

const MIME = {
  PDF: 'application/pdf',
  DOCX: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  GDOC: 'application/vnd.google-apps.document',
  XLSX: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  GSHEET: 'application/vnd.google-apps.spreadsheet',
};

const ROOT_FOLDER_NAME = '定期評量試卷檢查系統（機密）';

const SHEET = {
  SESSIONS: '評量場次',
  ASSIGNMENTS: '命題分派',
  UNITS: '評量範圍',
  TEXTBOOKS: '教材清單',
  DIGESTS: '教材重點',
  VERSIONS: '考卷版本',
  QUESTIONS: '逐題分析',
  FINDINGS: '修改建議',
  CHECKLIST: '檢核表',
  JOBS: '工作佇列',
  USAGE: '用量紀錄',
  SETTINGS: '設定',
  LOG: '操作紀錄',
};

const HEADERS = {
  評量場次: ['場次ID', '名稱', '狀態', '建立時間'],
  命題分派: ['分派ID', '場次ID', '年級', '科目', '命題教師帳號', '教師姓名', '截止日', '狀態', '建議表ID'],
  評量範圍: ['分派ID', '順序', '單元名稱', '授課節數'],
  教材清單: ['教材ID', '分派ID', '檔名', '檔案ID', '類型', '上傳時間', '狀態', '說明'],
  教材重點: ['教材ID', '分派ID', '單元名稱', '在範圍內', '學習重點', '關鍵字詞', '頁碼'],
  考卷版本: ['版本ID', '分派ID', '版次', '檔名', '檔案ID', '類型', 'PDF檔案ID', '上傳者', '上傳時間', '狀態', '說明', '自我檢核', 'docx統計', '頁面影像ID', '送出時間'],
  逐題分析: ['版本ID', '大題', '題號', '題型', '題目摘要', '配分', '單元', '認知層次', '範圍判定', '教材依據', '理由', '刻意出錯題'],
  修改建議: ['建議ID', '版本ID', '題號', '類別', '重要性', '原文', '問題說明', '建議改法', '教材依據', '把握程度', '檢查者確認', '教師回覆', '理由', '複查結果', 'AI複核'],
  檢核表: ['版本ID', '項次', '項目', '結果', '說明', '檢查方式'],
  工作佇列: ['工作ID', '種類', '對象ID', '步驟', '狀態', '嘗試次數', '更新時間', '訊息'],
  用量紀錄: ['時間', '對象ID', '步驟', '模型', '輸入token', '輸出token', '估計費用USD'],
  設定: ['項目', '值', '說明'],
  操作紀錄: ['時間', '帳號', '動作', '對象ID', '說明'],
};

/** 「設定」分頁的預設值；初始化時只補缺少的項目，不覆蓋已修改的值 */
const DEFAULT_SETTINGS = [
  ['AI模型', 'gemini-3.6-flash', 'Gemini 模型代碼'],
  ['備援模型', 'gemini-helium, gemini-4-hydrogen, gemini-3.8-flash', 'AI模型忙線或額度用完時依序改用，可填多個並用逗號分開；不想換模型就填和 AI模型 一樣的代碼'],
  ['第二模型', 'gemini-4-hydrogen', '校對與試做題目會再用這個模型各做一次，減少漏抓；不需要時填「無」'],
  ['忙線時用優先服務', '是', '填「是」時，AI 忙線的重試會輪流改用 Gemini 優先服務（Priority），單價約為 1.8 倍'],
  ['思考程度', 'medium', 'low、medium、high；越高越慢、越貴。整理教材固定用 low'],
  ['每月費用上限USD', '30', '估計費用達到上限就停止呼叫 AI'],
  ['輸入單價USD', '1.5', '每百萬 token；請依官網公告更新'],
  ['輸出單價USD', '7.5', '每百萬 token，含思考 token；請依官網公告更新'],
  ['配分差距門檻', '5', '單元實際配分與理想配分相差達到這個分數就提醒'],
  ['最小字級', '12', 'docx 主要字級小於這個 pt 數就提醒'],
];

const STATUS = {
  WAITING: '待上傳',
  CHECKING: '檢查中',
  REVIEW: '待檢查者確認',
  FIXING: '待教師修正',
  FAILED: '檢查失敗',
  FINAL: '已定稿',
  SUPERSEDED: '已被新版取代',
};

/** 修改建議的「檢查者確認」；教師只看得到「保留」和「修改」的項目 */
const CONFIRM = { PENDING: '待確認', KEEP: '保留', EDIT: '修改', DROP: '刪除' };
const REPLY = { FIXED: '已修正', DECLINED: '不修正' };
const SEVERITIES = ['必改', '建議', '參考'];

/** 命題／審題檢核表。by：auto=系統計算、ai=AI 初判、self=命題教師自評 */
const CHECKLIST = [
  { id: 1, by: 'ai', text: '試題依據教材內容與教學目標設計，在評量範圍內' },
  { id: 2, by: 'ai', text: '取材依教材份量適當分配，涵蓋重要部分' },
  { id: 3, by: 'ai', text: '重視基本原理的理解與活用，而非零碎記憶' },
  { id: 4, by: 'ai', text: '兼顧各認知層次，配分比重適當' },
  { id: 5, by: 'ai', text: '難易適中，閱讀難度符合學生程度' },
  { id: 6, by: 'ai', text: '結合學生生活經驗' },
  { id: 7, by: 'ai', text: '題意明確、文字簡潔，錯字與標點正確' },
  { id: 8, by: 'ai', text: '每題只問一個明確的問題' },
  { id: 9, by: 'ai', text: '各題獨立，沒有其他題答案的線索' },
  { id: 10, by: 'ai', text: '答案確定，不引起爭議' },
  { id: 11, by: 'ai', text: '採正面敘述；用否定句時有明顯標示' },
  { id: 12, by: 'ai', text: '選擇題題幹完整，少用「以上皆非」，不用「以上皆是」' },
  { id: 13, by: 'ai', text: '避免歧視性字眼與爭議議題' },
  { id: 14, by: 'ai', text: '標頭正確：校名、學年度、學期、次別、年級、科目、班級座號姓名' },
  { id: 15, by: 'auto', text: '各大題標明配分，總分 100 分' },
  { id: 16, by: 'ai', text: '字體大小、行距、圖片清晰度與作答空間合適' },
  { id: 17, by: 'ai', text: '同一題不跨頁或跨欄' },
  { id: 18, by: 'self', text: '學生能在 40 分鐘內完成' },
  { id: 19, by: 'self', text: '沒有直接引用坊間測驗卷、參考書或考古題' },
  { id: 20, by: 'self', text: '已確認保密與迴避（例如子女就讀受測年級）' },
];
/** 檢核表項次對應的建議類別：有成立的建議時，AI 不能再評為「完全做到」 */
const CHECKLIST_LINKS = {
  1: ['範圍'], 7: ['錯字', '語句', '標點', '英文拼字文法', '用語'], 9: ['題目獨立性'], 10: ['答案爭議'], 12: ['題幹格式'], 14: ['標頭'],
};
const RATINGS = ['完全做到', '部分做到', '沒有做到', '無法判斷'];

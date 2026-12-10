import { createContext, ReactNode, useContext, useEffect, useState } from 'react';

// English and Urdu at launch, Urdu in RTL (SRS 2.2, 7.1). Keys fall back to English.
const ur: Record<string, string> = {
  // shell
  'School Portal': 'اسکول پورٹل', Dashboard: 'ڈیش بورڈ', Students: 'طلبہ', Admissions: 'داخلے', Staff: 'عملہ', Users: 'صارفین',
  Roles: 'کردار', 'School setup': 'اسکول سیٹ اپ', Import: 'درآمد', Promotion: 'ترقی', 'Audit log': 'آڈٹ لاگ', 'My account': 'میرا اکاؤنٹ',
  Schools: 'اسکول', 'Dev outbox': 'پیغامات (ڈیولپمنٹ)', 'Sign out': 'سائن آؤٹ', 'Switch role': 'کردار تبدیل کریں',
  'Dark mode': 'ڈارک موڈ', 'Light mode': 'لائٹ موڈ', People: 'افراد', Academics: 'تعلیمی', Administration: 'انتظامیہ', Platform: 'پلیٹ فارم',
  'My children': 'میرے بچے', 'My profile': 'میری پروفائل', Overview: 'جائزہ',
  // roles
  super_admin: 'سپر ایڈمن', school_admin: 'اسکول ایڈمن', principal: 'پرنسپل', teacher: 'استاد', accountant: 'اکاؤنٹنٹ',
  student: 'طالب علم', parent: 'والدین', receptionist: 'داخلہ افسر', librarian: 'لائبریرین', transport_manager: 'ٹرانسپورٹ مینیجر', store_keeper: 'اسٹور کیپر',
  // common
  Save: 'محفوظ کریں', Cancel: 'منسوخ', Close: 'بند کریں', Edit: 'ترمیم', Add: 'شامل کریں', Search: 'تلاش', Status: 'حیثیت',
  Name: 'نام', Class: 'کلاس', Section: 'سیکشن', Campus: 'کیمپس', Actions: 'اقدامات', Loading: 'لوڈ ہو رہا ہے…', 'No records': 'کوئی ریکارڈ نہیں',
  'Load more': 'مزید دکھائیں', Mobile: 'موبائل', Email: 'ای میل', Gender: 'جنس', Male: 'لڑکا', Female: 'لڑکی', 'Date of birth': 'تاریخ پیدائش',
  Guardian: 'سرپرست', Guardians: 'سرپرست', Relationship: 'رشتہ', father: 'والد', mother: 'والدہ', guardian: 'سرپرست', other: 'دیگر',
  Submit: 'جمع کرائیں', Next: 'آگے', Back: 'واپس', Required: 'ضروری', Yes: 'ہاں', No: 'نہیں', All: 'سب',
  // statuses
  active: 'فعال', invited: 'مدعو', suspended: 'معطل', deactivated: 'غیر فعال', withdrawn: 'خارج', graduated: 'فارغ التحصیل',
  submitted: 'جمع شدہ', under_review: 'زیر جائزہ', info_requested: 'معلومات درکار', test_scheduled: 'ٹیسٹ مقرر', approved: 'منظور',
  rejected: 'مسترد', waitlisted: 'انتظار فہرست', on_leave: 'چھٹی پر', left: 'چھوڑ گئے',
  // login
  'Sign in': 'سائن ان', 'School code': 'اسکول کوڈ', 'Email or mobile': 'ای میل یا موبائل', Password: 'پاس ورڈ', 'Forgot password?': 'پاس ورڈ بھول گئے؟',
  'Sign in with mobile code': 'موبائل کوڈ سے سائن ان', 'Sign in with password': 'پاس ورڈ سے سائن ان', 'Send code': 'کوڈ بھیجیں',
  'Verification code': 'تصدیقی کوڈ', Verify: 'تصدیق کریں', 'Complete School Management in One Portal': 'مکمل اسکول مینجمنٹ ایک پورٹل میں',
  'School Management Portal': 'اسکول مینجمنٹ پورٹل', 'Trouble signing in? Contact the school office': 'سائن ان میں مسئلہ؟ اسکول آفس سے رابطہ کریں',
  Attendance: 'حاضری', Fees: 'فیس', Results: 'نتائج', Communication: 'رابطہ', 'Apply for admission': 'داخلے کے لیے درخواست دیں',
  'One Login for the': 'پورے اسکول کے لیے', 'Whole School': 'ایک ہی لاگ اِن',
  'Attendance, timetable, results, fees and communication — for admins, teachers, students and parents in one place.':
    'حاضری، ٹائم ٹیبل، نتائج، فیس اور رابطہ — ایڈمن، اساتذہ، طلبہ اور والدین کے لیے ایک ہی جگہ۔',
  'Admin / Staff': 'ایڈمن / عملہ', Teacher: 'استاد', Student: 'طالب علم', Parent: 'والدین',
  'Manage the school, users and operations': 'اسکول، صارفین اور انتظامات سنبھالیں',
  'Mark attendance, manage classes, enter marks': 'حاضری لگائیں، کلاسیں سنبھالیں، نمبر درج کریں',
  'View timetable, homework, results and more': 'ٹائم ٹیبل، ہوم ورک، نتائج اور بہت کچھ دیکھیں',
  "Track your child's attendance, progress and fees": 'اپنے بچے کی حاضری، پیش رفت اور فیس دیکھیں',
  'Choose how you use the portal': 'منتخب کریں کہ آپ پورٹل کیسے استعمال کرتے ہیں', 'Enter your password': 'اپنا پاس ورڈ درج کریں',
  'Remember this device for 30 days': 'اس ڈیوائس کو 30 دن یاد رکھیں', 'School code not found': 'اسکول کوڈ نہیں ملا',
  'Admin, principal and accountant accounts use two-step verification (MFA) for extra security.':
    'اضافی حفاظت کے لیے ایڈمن، پرنسپل اور اکاؤنٹنٹ کے اکاؤنٹس میں دو مرحلہ تصدیق (MFA) ہوتی ہے۔',
  'Use the email address or mobile number the school registered for you.': 'وہ ای میل یا موبائل نمبر استعمال کریں جو اسکول نے آپ کے لیے درج کیا ہے۔',
  'Parents and students can also sign in with a code sent to their registered mobile.': 'والدین اور طلبہ اپنے رجسٹرڈ موبائل پر بھیجے گئے کوڈ سے بھی سائن ان کر سکتے ہیں۔',
  'Demo sign-in': 'ڈیمو سائن ان', Fill: 'بھریں', 'All demo accounts': 'تمام ڈیمو اکاؤنٹس',
  'Track application': 'درخواست کی صورتحال', 'Admission form': 'داخلہ فارم', 'Application number': 'درخواست نمبر',
  'Student details': 'طالب علم کی تفصیلات', 'Guardian details': 'سرپرست کی تفصیلات', Documents: 'دستاویزات', 'Class applied': 'مطلوبہ کلاس',
  'Student full name': 'طالب علم کا پورا نام', 'Previous school': 'پچھلا اسکول', 'B-form number': 'ب فارم نمبر',
  'Guardian name': 'سرپرست کا نام', 'Guardian mobile': 'سرپرست کا موبائل', 'Messaging consent': 'پیغامات کی اجازت',
  'Verify mobile': 'موبائل کی تصدیق', 'Mobile verified': 'موبائل کی تصدیق ہو گئی', 'Application received': 'درخواست موصول ہو گئی',
  'Coming in a later phase': 'اگلے مرحلے میں دستیاب', 'Upcoming holidays': 'آنے والی تعطیلات',
  // Phase 2
  'Online lectures': 'آن لائن لیکچرز', 'Progress reports': 'پیش رفت رپورٹس', 'Messaging & integrations': 'پیغامات اور انٹیگریشنز',
  'Finance & results': 'فیس اور نتائج', 'Marks entry': 'نمبروں کا اندراج', 'Exams & results': 'امتحانات اور نتائج', 'Held results': 'روکے گئے نتائج',
  'Daily work': 'روزمرہ کام', Timetable: 'ٹائم ٹیبل', 'Daily diary': 'روزانہ ڈائری', Homework: 'ہوم ورک', Planners: 'منصوبہ بندی', 'Books & notes': 'کتابیں اور نوٹس',
  Leave: 'چھٹی', Substitutions: 'متبادل استاد', Notices: 'نوٹس', 'Popup alerts': 'فوری اعلانات', Calendar: 'کیلنڈر',
  Meetings: 'ملاقاتیں', Appointments: 'وقت کی بکنگ', Messages: 'پیغامات', Complaints: 'شکایات', 'Timetable editor': 'ٹائم ٹیبل ترتیب',
};

// The full page-text dictionary (~200 kB) loads only when someone uses Urdu, so English users never download it.
const dict: Record<string, string> = { ...ur };
let fullDict: Promise<void> | null = null;
function loadUrdu() {
  fullDict ??= import('./i18n-ur').then(m => { Object.assign(dict, m.UR_TEXT, ur); });
  return fullDict;
}
if (localStorage.getItem('sp.lang') === 'ur') void loadUrdu();
const URDU = /[؀-ۿ]/;

/** Urdu for one piece of page text, keeping its surrounding spaces; null when there is none. */
function urduFor(text: string): string | null {
  const key = text.trim();
  if (!key || URDU.test(key) || !/[A-Za-z]/.test(key)) return null;
  let v = dict[key];
  if (!v) { const m = key.match(/^(.*?)([:：.…?]+)$/); if (m && dict[m[1]]) v = dict[m[1]] + (m[2] === '.' ? '۔' : m[2] === '?' ? '؟' : m[2]); }
  // "Assalam-o-Alaikum, Ayesha" / "Teacher: Faisal" — a known lead-in followed by a name or value
  if (!v) { const m = key.match(/^(.+?[,:])\s(.+)$/); if (m && dict[m[1]]) v = `${dict[m[1]]} ${m[2]}`; }
  // "School Admin · Session 2026-27" — translate the parts that are known
  if (!v && key.includes(' · ')) {
    const parts = key.split(' · ');
    const done = parts.map(p => dict[p] ?? p);
    if (done.some((p, i) => p !== parts[i])) v = done.join(' · ');
  }
  return v ? text.replace(key, v) : null;
}

const ATTRS = ['placeholder', 'title', 'aria-label'];
const SKIP = 'script, style, textarea, code, pre, [contenteditable="true"], [data-no-translate], [translate="no"]';

/**
 * Urdu mode for text written directly in page code: translates rendered text nodes and the placeholder,
 * title and aria-label attributes, and keeps doing so as React updates the page. Only the text of existing
 * nodes is changed (never the node structure), so React keeps working normally. Switching back restores English.
 */
function useDomUrdu(lang: Lang, ready: boolean) {
  useEffect(() => {
    if (lang !== 'ur') return;
    const texts = new WeakMap<Text, { en: string; ur: string }>();
    const doText = (n: Text) => {
      const cur = n.nodeValue ?? '';
      if (texts.get(n)?.ur === cur) return;
      if (n.parentElement?.closest(SKIP)) return;
      const ur = urduFor(cur);
      if (ur) { texts.set(n, { en: cur, ur }); n.nodeValue = ur; }
    };
    const doEl = (el: Element) => {
      for (const a of ATTRS) {
        const v = el.getAttribute(a);
        const ur = v && urduFor(v);
        if (ur) { el.setAttribute(`data-en-${a}`, v!); el.setAttribute(a, ur); }
      }
    };
    const walk = (root: Node) => {
      if (root.nodeType === Node.TEXT_NODE) return doText(root as Text);
      if (root.nodeType !== Node.ELEMENT_NODE || (root as Element).closest(SKIP)) return;
      doEl(root as Element);
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
      for (let n = w.nextNode(); n; n = w.nextNode()) n.nodeType === Node.TEXT_NODE ? doText(n as Text) : doEl(n as Element);
    };
    walk(document.body);
    const mo = new MutationObserver(list => {
      for (const m of list) {
        if (m.type === 'characterData') doText(m.target as Text);
        else if (m.type === 'attributes') doEl(m.target as Element);
        else m.addedNodes.forEach(walk);
      }
    });
    mo.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS });
    return () => {
      mo.disconnect();
      const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        if (n.nodeType === Node.TEXT_NODE) { const r = texts.get(n as Text); if (r && n.nodeValue === r.ur) n.nodeValue = r.en; continue; }
        const el = n as Element;
        for (const a of ATTRS) { const en = el.getAttribute(`data-en-${a}`); if (en != null) { el.setAttribute(a, en); el.removeAttribute(`data-en-${a}`); } }
      }
    };
  }, [lang, ready]);
}

type Lang = 'en' | 'ur';
type CtxT = { lang: Lang; setLang: (l: Lang) => void; t: (s: string) => string; theme: string; toggleTheme: () => void };
const Ctx = createContext<CtxT>({ lang: 'en', setLang: () => {}, t: s => s, theme: 'light', toggleTheme: () => {} });

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLang] = useState<Lang>(() => (localStorage.getItem('sp.lang') as Lang) || 'en');
  const [theme, setTheme] = useState(() => localStorage.getItem('sp.theme') ||
    (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
  useEffect(() => {
    localStorage.setItem('sp.lang', lang);
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'ur' ? 'rtl' : 'ltr';
  }, [lang]);
  useEffect(() => {
    localStorage.setItem('sp.theme', theme);
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  const [urduReady, setUrduReady] = useState(false);
  useEffect(() => {
    if (lang === 'ur' && !urduReady) void loadUrdu().then(() => setUrduReady(true));
  }, [lang, urduReady]);
  useDomUrdu(lang, urduReady);
  const t = (s: string) => (lang === 'ur' ? dict[s] ?? s : s);
  return <Ctx.Provider value={{ lang, setLang, t, theme, toggleTheme: () => setTheme(x => (x === 'dark' ? 'light' : 'dark')) }}>{children}</Ctx.Provider>;
}

export const useI18n = () => useContext(Ctx);
export const useT = () => useContext(Ctx).t;

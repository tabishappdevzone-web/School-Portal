/** English / Urdu labels for the mobile app (SRS 7.1: Urdu with RTL layout). */
const UR: Record<string, string> = {
  Home: 'ہوم', Diary: 'ڈائری', Fees: 'فیس', More: 'مزید', Timetable: 'ٹائم ٹیبل', Attendance: 'حاضری', Lectures: 'لیکچرز',
  Results: 'نتائج', 'Progress reports': 'پیش رفت رپورٹس', Notifications: 'اطلاعات', Settings: 'ترتیبات', 'Sign out': 'سائن آؤٹ',
  'Sign in': 'سائن اِن', 'School code': 'اسکول کوڈ', 'Email or mobile': 'ای میل یا موبائل', Password: 'پاس ورڈ', 'Verification code': 'تصدیقی کوڈ',
  'You are offline': 'آپ آف لائن ہیں', 'Saved': 'محفوظ', Today: 'آج', 'Pay online': 'آن لائن ادائیگی', Join: 'شامل ہوں', 'Mark all present': 'سب حاضر',
  Submit: 'جمع کریں', Present: 'حاضر', Absent: 'غیر حاضر', Late: 'دیر سے', Leave: 'چھٹی', Language: 'زبان', 'Waiting to sync': 'سنک کا انتظار',
  'No entries': 'کوئی اندراج نہیں', Homework: 'ہوم ورک', 'Online lectures': 'آن لائن لیکچرز', 'My children': 'میرے بچے', Balance: 'بقایا',
  'Result on hold': 'نتیجہ روکا گیا ہے', 'Join audio only': 'صرف آواز کے ساتھ', 'Start lecture': 'لیکچر شروع کریں', Back: 'واپس',
};
export type Lang = 'en' | 'ur';
export const translate = (lang: Lang) => (s: string) => (lang === 'ur' ? UR[s] ?? s : s);

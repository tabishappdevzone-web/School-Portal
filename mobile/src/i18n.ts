import { UR_R2 } from './i18n-r2';

/** English / Urdu labels for the mobile app (SRS 7.1: Urdu with RTL layout). */
const UR: Record<string, string> = {
  Home: 'ہوم', Diary: 'ڈائری', Fees: 'فیس', More: 'مزید', Timetable: 'ٹائم ٹیبل', Attendance: 'حاضری', Lectures: 'لیکچرز',
  Results: 'نتائج', 'Progress reports': 'پیش رفت رپورٹس', Notifications: 'اطلاعات', Settings: 'ترتیبات', 'Sign out': 'سائن آؤٹ',
  'Sign in': 'سائن اِن', 'School code': 'اسکول کوڈ', 'Email or mobile': 'ای میل یا موبائل', Password: 'پاس ورڈ', 'Verification code': 'تصدیقی کوڈ',
  'You are offline': 'آپ آف لائن ہیں', 'Saved': 'محفوظ', Today: 'آج', 'Pay online': 'آن لائن ادائیگی', Join: 'شامل ہوں', 'Mark all present': 'سب حاضر',
  Submit: 'جمع کریں', Present: 'حاضر', Absent: 'غیر حاضر', Late: 'دیر سے', Leave: 'چھٹی', Language: 'زبان', 'Waiting to sync': 'سنک کا انتظار',
  'No entries': 'کوئی اندراج نہیں', Homework: 'ہوم ورک', 'Online lectures': 'آن لائن لیکچرز', 'My children': 'میرے بچے', Balance: 'بقایا',
  'Result on hold': 'نتیجہ روکا گیا ہے', 'Join audio only': 'صرف آواز کے ساتھ', 'Start lecture': 'لیکچر شروع کریں', Back: 'واپس',
  Parent: 'والدین', Student: 'طالب علم', Teacher: 'استاد', 'Admin / Staff': 'ایڈمن / عملہ', 'Choose how you use the portal': 'منتخب کریں آپ پورٹل کیسے استعمال کرتے ہیں',
  'School code not found': 'اسکول کوڈ نہیں ملا', 'Checking…': 'جانچ ہو رہی ہے…', 'Enter your password': 'اپنا پاس ورڈ لکھیں', Show: 'دکھائیں', Hide: 'چھپائیں',
  'Show password': 'پاس ورڈ دکھائیں', 'Hide password': 'پاس ورڈ چھپائیں', 'Remember this device': 'یہ ڈیوائس یاد رکھیں', 'Forgot password?': 'پاس ورڈ بھول گئے؟',
  'Two-step verification': 'دو مرحلہ تصدیق', 'Enter the code sent to your phone.': 'اپنے فون پر بھیجا گیا کوڈ لکھیں۔', Verify: 'تصدیق کریں',
  'Open the web portal': 'ویب پورٹل کھولیں', 'School Management Portal': 'اسکول مینجمنٹ پورٹل', 'Your school in your pocket': 'آپ کا اسکول، آپ کی جیب میں', 'Attendance · Diary · Fees · Results': 'حاضری · ڈائری · فیس · نتائج',
  'Use the mobile number or email the school has for you.': 'وہ موبائل نمبر یا ای میل استعمال کریں جو اسکول کے پاس درج ہے۔',
  'Use the login your school gave you.': 'وہ لاگ اِن استعمال کریں جو اسکول نے آپ کو دیا ہے۔',
  'Mark attendance, post diary and run lectures from your phone.': 'اپنے فون سے حاضری لگائیں، ڈائری لکھیں اور لیکچر لیں۔',
  'School Admin, Principal and Accountant work in the web portal.': 'اسکول ایڈمن، پرنسپل اور اکاؤنٹنٹ ویب پورٹل پر کام کرتے ہیں۔',
  Break: 'وقفہ', 'Break duty': 'وقفے کی ڈیوٹی',
  'Your sign-in is protected. Never share your password or codes.': 'آپ کا سائن اِن محفوظ ہے۔ اپنا پاس ورڈ یا کوڈ کسی کو نہ بتائیں۔',
};
export type Lang = 'en' | 'ur';
export const translate = (lang: Lang) => (s: string) => (lang === 'ur' ? UR[s] ?? UR_R2[s] ?? s : s);

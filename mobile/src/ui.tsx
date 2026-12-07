import { ReactNode, createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View, RefreshControl, TextInputProps, ViewStyle } from 'react-native';
import { api, ApiError, errorText, lastSchool, OfflineError, request, Session, tokens, clearCache } from './core';
import { Lang, translate } from './i18n';
import { registerPush, unregisterPush } from './push';

export const C = {
  bg: '#F4F6FA', card: '#FFFFFF', text: '#14202E', text2: '#5B6B7D', border: '#E1E6EE', accent: '#1F6FEB', accentSoft: '#E7F0FE',
  brand: '#146F6F', brandSoft: '#E6F3F2',
  ok: '#1A7F4B', okSoft: '#E5F5EC', bad: '#C62828', badSoft: '#FDECEC', warn: '#9A6700', warnSoft: '#FFF5D6',
};

// ------------------------------------------------------------- app context
export interface Me { id: string; fullName: string; activeRole: string; roles: string[]; permissions: Record<string, string>; staffId?: string | null; studentId?: string | null;
  linkedStudents: { id: string; fullName: string; classSection: string | null }[]; tenant: { name: string; code: string }; preferredLanguage?: string }
export interface Route { name: string; params?: any }
/** remember: keep the session after the app closes; role: the role tile chosen on the sign-in screen. */
export interface SignInOpts { remember?: boolean; role?: string }
interface Ctx {
  me: Me | null; ready: boolean; lang: Lang; t: (s: string) => string; setLang: (l: Lang) => void;
  signIn: (tenantCode: string, identifier: string, password: string, opts?: SignInOpts) => Promise<{ challengeId?: string; devCode?: string } | null>;
  verifyMfa: (tenantCode: string, challengeId: string, code: string, opts?: SignInOpts) => Promise<void>;
  switchRole: (role: string) => Promise<void>; signOut: () => Promise<void>;
  tab: string; setTab: (t: string) => void; stack: Route[]; push: (r: Route) => void; back: () => void;
  child: string; setChild: (id: string) => void; toast: (m: string, bad?: boolean) => void;
}
const AppCtx = createContext<Ctx>(null as any);
export const useApp = () => useContext(AppCtx);
export const SUPPORTED_ROLES = ['parent', 'student', 'teacher'];

export function AppProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [ready, setReady] = useState(false);
  const [lang, setLang] = useState<Lang>('en');
  const [tab, setTab] = useState('home');
  const [stack, setStack] = useState<Route[]>([]);
  const [child, setChild] = useState('');
  const [msg, setMsg] = useState<{ text: string; bad?: boolean } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const toast = useCallback((text: string, bad?: boolean) => { setMsg({ text, bad }); clearTimeout(timer.current); timer.current = setTimeout(() => setMsg(null), 3500); }, []);

  const loadMe = useCallback(async () => {
    const m = await api.get<Me>('/me');
    const s = tokens.get();
    if (s) await tokens.set({ ...s, userId: m.id, activeRole: m.activeRole });
    setMe(m);
    setChild(c => c || m.linkedStudents?.[0]?.id || '');
    if (m.preferredLanguage === 'ur') setLang('ur');
    if (SUPPORTED_ROLES.includes(m.activeRole)) registerPush();
    return m;
  }, []);

  useEffect(() => {
    tokens.onSignedOut(() => { setMe(null); setStack([]); });
    (async () => {
      const s = await tokens.load();
      if (s) { try { await loadMe(); } catch (e) { if (!(e instanceof OfflineError)) await tokens.set(null); else toast(errorText(e), true); } }
      setReady(true);
    })();
  }, []);

  const finish = async (tenantCode: string, t: any, opts: SignInOpts = {}) => {
    tokens.setPersist(opts.remember !== false);
    await tokens.set({ accessToken: t.accessToken, refreshToken: t.refreshToken, activeRole: t.activeRole, tenantCode } as Session);
    await lastSchool.set(tenantCode);
    const m = await loadMe();
    // Start in the role chosen on the sign-in screen when the account has it; otherwise in a role the app supports
    // (OD-10: Admin and Accountant use the web portal).
    if (opts.role && opts.role !== m.activeRole && m.roles.includes(opts.role)) await switchRole(opts.role);
    else if (!SUPPORTED_ROLES.includes(m.activeRole)) { const r = m.roles.find(x => SUPPORTED_ROLES.includes(x)); if (r) await switchRole(r); }
    setTab('home'); setStack([]);
  };
  const switchRole = async (role: string) => {
    const r = await api.put<any>('/me/active-role', { role });
    await tokens.set({ ...tokens.get()!, accessToken: r.accessToken, activeRole: r.activeRole });
    await loadMe(); setTab('home'); setStack([]);
  };
  const value: Ctx = {
    me, ready, lang, t: translate(lang), setLang, tab, setTab: t => { setTab(t); setStack([]); }, stack,
    push: r => setStack(s => [...s, r]), back: () => setStack(s => s.slice(0, -1)), child, setChild, toast,
    signIn: async (tenantCode, identifier, password, opts) => {
      const r = await request<any>('POST', '/auth/sign-in', { body: { tenantCode, identifier, password }, auth: false });
      if (r.challengeId) return { challengeId: r.challengeId, devCode: r.devCode };
      await finish(tenantCode, r, opts);
      return null;
    },
    verifyMfa: async (tenantCode, challengeId, code, opts) => finish(tenantCode, await request<any>('POST', '/auth/mfa/verify', { body: { tenantCode, challengeId, code }, auth: false }), opts),
    switchRole,
    signOut: async () => {
      await unregisterPush();
      try { await api.post('/auth/sign-out'); } catch { /* offline */ }
      await clearCache(); await tokens.set(null); setMe(null); setStack([]); setTab('home');
    },
  };
  return (
    <AppCtx.Provider value={value}>
      <View style={{ flex: 1, direction: lang === 'ur' ? 'rtl' : 'ltr' }}>{children}</View>
      {msg && <View style={[s.toast, msg.bad && { backgroundColor: C.bad }]} accessibilityLiveRegion="polite"><Text style={{ color: '#fff' }}>{msg.text}</Text></View>}
    </AppCtx.Provider>
  );
}

// ------------------------------------------------------------- data hook
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[] = []) {
  const [state, setState] = useState<{ data?: T; error?: unknown; loading: boolean }>({ loading: true });
  const seq = useRef(0);
  const reload = useCallback(async () => {
    const n = ++seq.current;
    setState(st => ({ ...st, loading: true }));
    try { const data = await fn(); if (n === seq.current) setState({ data, loading: false }); }
    catch (error) { if (n === seq.current) setState(st => ({ ...st, error, loading: false })); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => { reload(); }, [reload]);
  return { ...state, reload };
}

// -------------------------------------------------------------- components
export function Screen({ title, children, onRefresh, refreshing, right, back }: { title: string; children: ReactNode; onRefresh?: () => void; refreshing?: boolean; right?: ReactNode; back?: boolean }) {
  const app = useApp();
  return (
    <View style={{ flex: 1 }}>
      <View style={s.header}>
        {back && <Pressable onPress={app.back} accessibilityRole="button" accessibilityLabel={app.t('Back')} style={{ paddingRight: 10 }}><Text style={{ color: C.accent, fontSize: 16 }}>‹ {app.t('Back')}</Text></Pressable>}
        <Text style={s.h1} accessibilityRole="header">{title}</Text>
        <View style={{ marginLeft: 'auto' }}>{right}</View>
      </View>
      <ScrollView contentContainerStyle={{ padding: 14, paddingBottom: 40, gap: 10 }} refreshControl={onRefresh ? <RefreshControl refreshing={!!refreshing} onRefresh={onRefresh} /> : undefined}>
        {children}
      </ScrollView>
    </View>
  );
}
export const Card = ({ children, style, onPress }: { children: ReactNode; style?: ViewStyle; onPress?: () => void }) =>
  onPress ? <Pressable onPress={onPress} style={({ pressed }) => [s.card, style, pressed && { opacity: 0.7 }]} accessibilityRole="button">{children}</Pressable> : <View style={[s.card, style]}>{children}</View>;
export const H = ({ children }: { children: ReactNode }) => <Text style={s.h2}>{children}</Text>;
export const T = ({ children, muted, small, bold, color, style }: { children: ReactNode; muted?: boolean; small?: boolean; bold?: boolean; color?: string; style?: any }) =>
  <Text style={[{ color: color ?? (muted ? C.text2 : C.text), fontSize: small ? 12.5 : 15, fontWeight: bold ? '700' : '400' }, style]}>{children}</Text>;
export const Row = ({ children, style }: { children: ReactNode; style?: ViewStyle }) => <View style={[{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }, style]}>{children}</View>;
export function Button({ title, onPress, kind = 'primary', disabled, small }: { title: string; onPress: () => void; kind?: 'primary' | 'plain' | 'danger'; disabled?: boolean; small?: boolean }) {
  const bg = kind === 'primary' ? C.accent : kind === 'danger' ? C.bad : C.card;
  return <Pressable onPress={onPress} disabled={disabled} accessibilityRole="button" accessibilityState={{ disabled }}
    style={({ pressed }) => [s.btn, small && { paddingVertical: 6, paddingHorizontal: 10 }, { backgroundColor: bg, borderColor: kind === 'plain' ? C.border : bg, opacity: disabled ? 0.5 : pressed ? 0.8 : 1 }]}>
    <Text style={{ color: kind === 'plain' ? C.text : '#fff', fontWeight: '600', fontSize: small ? 13 : 15 }}>{title}</Text></Pressable>;
}
export function Chip({ label, tone = 'neutral' }: { label: string; tone?: 'ok' | 'bad' | 'warn' | 'neutral' | 'accent' }) {
  const m = { ok: [C.okSoft, C.ok], bad: [C.badSoft, C.bad], warn: [C.warnSoft, C.warn], neutral: ['#EEF1F5', C.text2], accent: [C.accentSoft, C.accent] }[tone];
  return <View style={{ backgroundColor: m[0], borderRadius: 999, paddingHorizontal: 9, paddingVertical: 2 }}><Text style={{ color: m[1], fontSize: 12, fontWeight: '600' }}>{label}</Text></View>;
}
export const Input = (p: TextInputProps & { label: string; error?: string }) => (
  <View style={{ gap: 4 }}>
    <Text style={{ color: C.text2, fontSize: 13 }}>{p.label}</Text>
    <TextInput {...p} accessibilityLabel={p.label} placeholderTextColor="#98A2B3" style={[s.input, p.style, p.error && { borderColor: C.bad }]} />
    {p.error && <Text style={{ color: C.bad, fontSize: 12 }}>{p.error}</Text>}
  </View>
);
export const Loading = () => <View style={{ padding: 30 }}><ActivityIndicator color={C.accent} /></View>;
export const Empty = ({ text }: { text: string }) => <View style={{ padding: 30, alignItems: 'center' }}><Text style={{ color: C.text2 }}>{text}</Text></View>;
export function ErrorBox({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return <View style={[s.card, { backgroundColor: error instanceof OfflineError ? C.warnSoft : C.badSoft }]}>
    <Text style={{ color: error instanceof OfflineError ? C.warn : C.bad }}>{errorText(error)}</Text>
    {onRetry && <View style={{ marginTop: 8 }}><Button small kind="plain" title="Retry" onPress={onRetry} /></View>}</View>;
}
export const OfflineNote = ({ savedAt }: { savedAt: string }) => <View style={[s.card, { backgroundColor: C.warnSoft, paddingVertical: 8 }]}><Text style={{ color: C.warn, fontSize: 13 }}>Offline — saved copy from {new Date(savedAt).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}</Text></View>;

/** Child chips for guardians with more than one child. */
export function ChildPicker() {
  const { me, child, setChild } = useApp();
  if (me?.activeRole !== 'parent' || (me.linkedStudents?.length ?? 0) < 2) return null;
  return <Row>{me.linkedStudents.map(k => <Pressable key={k.id} onPress={() => setChild(k.id)} accessibilityRole="button" accessibilityState={{ selected: k.id === child }}
    style={[s.chipBtn, k.id === child && { backgroundColor: C.accent, borderColor: C.accent }]}><Text style={{ color: k.id === child ? '#fff' : C.text, fontSize: 13 }}>{k.fullName.split(' ')[0]}</Text></Pressable>)}</Row>;
}
/** The student a family screen shows: own record for a student, the chosen child for a parent, none for staff. */
export const studentFor = (me: Me | null, child: string) => (me?.activeRole === 'student' ? me.studentId ?? '' : me?.activeRole === 'parent' ? child : '');
export { ApiError };

export const s = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingTop: 14, paddingBottom: 10, backgroundColor: C.card, borderBottomWidth: 1, borderColor: C.border },
  h1: { fontSize: 20, fontWeight: '700', color: C.text },
  h2: { fontSize: 16, fontWeight: '700', color: C.text, marginTop: 6 },
  card: { backgroundColor: C.card, borderRadius: 14, padding: 14, borderWidth: 1, borderColor: C.border, gap: 6 },
  btn: { borderRadius: 10, paddingVertical: 11, paddingHorizontal: 16, alignItems: 'center', borderWidth: 1 },
  input: { borderWidth: 1, borderColor: C.border, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontSize: 16, backgroundColor: '#fff', color: C.text },
  toast: { position: 'absolute', bottom: 90, left: 20, right: 20, backgroundColor: '#1F2937', borderRadius: 12, padding: 12, alignItems: 'center' },
  chipBtn: { borderWidth: 1, borderColor: C.border, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 6, backgroundColor: '#fff' },
});

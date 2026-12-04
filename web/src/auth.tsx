import { createContext, ReactNode, useCallback, useContext, useEffect, useState } from 'react';
import { api, tokens } from './api';

export interface Me {
  id: string; fullName: string; email: string | null; mobile: string | null; preferredLanguage: 'en' | 'ur'; mfaEnabled: boolean;
  tenant: { id: string; code: string; name: string; timezone: string };
  roles: string[]; roleDetails: { code: string; name: string; campusId: string | null }[]; activeRole: string;
  permissions: Record<string, string>; staffId: string | null; guardianId: string | null; studentId: string | null;
  linkedStudents: { id: string; grNo: string; fullName: string; classSection: string | null }[];
}

interface AuthCtx {
  me: Me | null;
  ready: boolean;
  can: (...perms: string[]) => boolean;
  acceptTokens: (t: { accessToken: string; refreshToken: string; activeRole?: string }, tenantCode: string, remember?: boolean) => Promise<void>;
  switchRole: (role: string) => Promise<void>;
  signOut: () => Promise<void>;
  refreshMe: () => Promise<void>;
}

const Ctx = createContext<AuthCtx>(null as any);
const IDLE_MS = 30 * 60 * 1000; // FR-AUTH-09: web idle timeout 30 minutes

export function AuthProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [ready, setReady] = useState(false);

  const refreshMe = useCallback(async () => {
    if (!tokens.get()) { setMe(null); return; }
    try { setMe(await api.get<Me>('/me')); } catch { setMe(null); }
  }, []);

  useEffect(() => {
    tokens.onSignedOut(() => setMe(null));
    refreshMe().finally(() => setReady(true));
  }, [refreshMe]);

  const signOut = useCallback(async () => {
    try { await api.post('/auth/sign-out'); } catch { /* already signed out */ }
    tokens.set(null);
    setMe(null);
  }, []);

  // Idle timeout
  useEffect(() => {
    if (!me) return;
    let h: ReturnType<typeof setTimeout>;
    const bump = () => { clearTimeout(h); h = setTimeout(() => { signOut(); sessionStorage.setItem('sp.idle', '1'); }, IDLE_MS); };
    const events = ['mousedown', 'keydown', 'touchstart', 'scroll'];
    events.forEach(e => window.addEventListener(e, bump, { passive: true }));
    bump();
    return () => { clearTimeout(h); events.forEach(e => window.removeEventListener(e, bump)); };
  }, [me, signOut]);

  const value: AuthCtx = {
    me, ready,
    can: (...perms) => !!me && perms.some(p => !!me.permissions[p]),
    acceptTokens: async (t, tenantCode, remember = true) => {
      tokens.set({ accessToken: t.accessToken, refreshToken: t.refreshToken, activeRole: t.activeRole, tenantCode, remember });
      localStorage.setItem('sp.school', tenantCode);
      await refreshMe();
    },
    switchRole: async role => {
      const r = await api.put('/me/active-role', { role });
      tokens.set({ ...tokens.get()!, accessToken: r.accessToken, activeRole: r.activeRole });
      await refreshMe();
    },
    signOut,
    refreshMe,
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export const useAuth = () => useContext(Ctx);

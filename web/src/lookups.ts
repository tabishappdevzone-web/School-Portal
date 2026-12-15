import { createElement as h, useState } from 'react';
import { api, qs } from './api';
import { useAuth } from './auth';
import { useAsync } from './ui';

/** For parents: chips to choose a linked child (Appendix E.3/E.6). For students: their own record. */
export function useChild() {
  const { me } = useAuth();
  const kids = me?.linkedStudents ?? [];
  const [picked, setPicked] = useState<string>(() => new URLSearchParams(location.search).get('student') || kids[0]?.id || '');
  // Staff who are also parents (e.g. a teacher with a child here) must not get their own child in staff views;
  // they only follow an explicit ?student= link.
  const studentId = me?.activeRole === 'student' ? me.studentId ?? ''
    : me?.activeRole === 'parent' ? picked
    : new URLSearchParams(location.search).get('student') ?? '';
  const picker = me?.activeRole === 'parent' && kids.length > 0 ? h('div', { className: 'filterchips', style: { marginBottom: 12 } },
    kids.map(k => h('button', { key: k.id, className: `fchip ${k.id === picked ? 'on' : ''}`, onClick: () => setPicked(k.id) }, `${k.fullName} · ${k.classSection ?? ''}`))) : null;
  return { studentId, picker, isFamily: me?.activeRole === 'parent' || me?.activeRole === 'student' };
}

export const addDays = (d: string, n: number) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
export const localToday = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
export const DAY = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export type SectionOpt = { id: string; label: string; classId: string; className: string; sessionId: string; sessionName: string; campusName: string; studentCount: number; classTeacherName?: string; classTeacherId?: string };

/** Sections list; empty for roles without school.view (students, parents, librarian…), which the API would refuse with 403. */
export function useSections(sessionId?: string) {
  const { can } = useAuth();
  const allowed = can('school.view', 'school.configure');
  return useAsync<SectionOpt[]>(() => (allowed ? api.get(`/sections${qs({ sessionId })}`) : Promise.resolve([])), [sessionId, allowed]);
}
export const useSessions = () => useAsync<any[]>(() => api.get('/sessions'), []);
export const useCampuses = () => useAsync<any[]>(() => api.get('/campuses'), []);
export const useClasses = () => useAsync<any[]>(() => api.get('/classes'), []);
export const useSubjects = () => useAsync<any[]>(() => api.get('/subjects'), []);
export const useRoles = () => useAsync<any[]>(() => api.get('/roles'), []);

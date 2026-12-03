import React, { useEffect } from 'react';
import { Pressable, Text, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import NetInfo from '@react-native-community/netinfo';
import { outbox } from './src/core';
import { onNotificationTap } from './src/push';
import { AppProvider, C, Loading, SUPPORTED_ROLES, useApp } from './src/ui';
import {
  AttendanceScreen, DiaryScreen, FeesScreen, HomeScreen, LecturesScreen, MoreScreen, NotificationsScreen, ProgressDetail, ProgressScreen,
  ResultDetail, ResultsScreen, SettingsScreen, SignInScreen, TimetableScreen, UnsupportedRole,
} from './src/screens';

/** Bottom navigation per role (SRS 7.1 / OD-10: Guardian, Student and Teacher apps). */
const TABS: Record<string, [string, string, string][]> = {
  parent: [['home', 'Home', '⌂'], ['diary', 'Diary', '✎'], ['fees', 'Fees', '₨'], ['more', 'More', '☰']],
  student: [['home', 'Home', '⌂'], ['timetable', 'Timetable', '▦'], ['diary', 'Diary', '✎'], ['lectures', 'Lectures', '▶'], ['more', 'More', '☰']],
  teacher: [['home', 'Home', '⌂'], ['attendance', 'Attendance', '✓'], ['timetable', 'Timetable', '▦'], ['lectures', 'Lectures', '▶'], ['more', 'More', '☰']],
};

function Body() {
  const app = useApp();
  // Send offline changes whenever the connection comes back (FR-ATT-12)
  useEffect(() => NetInfo.addEventListener(st => { if (st.isConnected && app.me) outbox.flush().then(r => r.sent && app.toast(`${r.sent} offline change(s) sent`)); }), [app.me?.id]);
  useEffect(() => onNotificationTap(link => {
    if (/^\/(diary|homework)/.test(link)) app.setTab('diary');
    else if (/^\/fees/.test(link)) app.setTab('fees');
    else if (/^\/results/.test(link)) app.push({ name: 'results' });
    else if (/^\/lectures/.test(link)) app.setTab('lectures');
    else if (/^\/progress/.test(link)) app.push({ name: 'progress' });
    else app.push({ name: 'notifications' });
  }), []);
  if (!app.ready) return <Loading />;
  if (!app.me) return <SignInScreen />;
  if (!SUPPORTED_ROLES.includes(app.me.activeRole)) return <UnsupportedRole />;
  const top = app.stack[app.stack.length - 1];
  const tabs = TABS[app.me.activeRole];
  const screen = top ? (
    top.name === 'result' ? <ResultDetail {...top.params} /> : top.name === 'results' ? <ResultsScreen /> : top.name === 'progress' ? <ProgressScreen />
      : top.name === 'progressDetail' ? <ProgressDetail {...top.params} /> : top.name === 'lectures' ? <LecturesScreen /> : top.name === 'timetable' ? <TimetableScreen />
        : top.name === 'notifications' ? <NotificationsScreen /> : <SettingsScreen />
  ) : ({ home: <HomeScreen />, diary: <DiaryScreen />, fees: <FeesScreen />, more: <MoreScreen />, timetable: <TimetableScreen />, attendance: <AttendanceScreen />, lectures: <LecturesScreen /> } as Record<string, React.ReactElement>)[app.tab] ?? <HomeScreen />;
  return (
    <View style={{ flex: 1 }}>
      <View style={{ flex: 1 }}>{screen}</View>
      <View style={{ flexDirection: 'row', borderTopWidth: 1, borderColor: C.border, backgroundColor: C.card }} accessibilityRole="tablist">
        {tabs.map(([key, label, icon]) => {
          const on = app.tab === key && !top;
          return <Pressable key={key} onPress={() => app.setTab(key)} accessibilityRole="tab" accessibilityState={{ selected: on }} accessibilityLabel={app.t(label)}
            style={{ flex: 1, alignItems: 'center', paddingVertical: 8 }}>
            <Text style={{ fontSize: 18, color: on ? C.accent : C.text2 }}>{icon}</Text>
            <Text style={{ fontSize: 11.5, color: on ? C.accent : C.text2, fontWeight: on ? '700' : '400' }}>{app.t(label)}</Text>
          </Pressable>;
        })}
      </View>
    </View>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <SafeAreaView style={{ flex: 1, backgroundColor: C.bg }} edges={['top', 'bottom']}>
        <StatusBar style="dark" />
        <AppProvider><Body /></AppProvider>
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

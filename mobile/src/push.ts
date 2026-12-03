/**
 * Push notifications (SRS 7.2: FCM/APNs through Expo; token lifecycle and cleanup).
 * The token is registered with POST /devices/push-token and removed on sign-out;
 * the API disables tokens the provider reports as invalid.
 */
import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import * as Device from 'expo-device';
import Constants from 'expo-constants';
import { api, APP_VERSION } from './core';

let currentToken: string | null = null;

if (Platform.OS !== 'web') {
  Notifications.setNotificationHandler({
    handleNotification: async n => ({
      shouldPlaySound: n.request.content.data?.event === 'URGENT_ANNOUNCEMENT',
      shouldSetBadge: true,
      shouldShowBanner: true,
      shouldShowList: true,
    }),
  });
}

/** Asks permission, gets the Expo push token and registers it. Returns null where push is unavailable (web, simulators without services, Expo Go on Android). */
export async function registerPush(): Promise<string | null> {
  if (Platform.OS === 'web' || !Device.isDevice) return null;
  try {
    if (Platform.OS === 'android') {
      // Android 13+: a channel must exist before the token/permission prompt
      await Notifications.setNotificationChannelAsync('default', { name: 'School messages', importance: Notifications.AndroidImportance.DEFAULT });
      await Notifications.setNotificationChannelAsync('urgent', { name: 'Urgent announcements', importance: Notifications.AndroidImportance.MAX, vibrationPattern: [0, 250, 250, 250] });
    }
    let perm = await Notifications.getPermissionsAsync();
    if (!perm.granted) perm = await Notifications.requestPermissionsAsync();
    if (!perm.granted) return null;
    const projectId = Constants?.expoConfig?.extra?.eas?.projectId ?? Constants?.easConfig?.projectId;
    if (!projectId) return null;   // set extra.eas.projectId in app.json after "eas init"
    const token = (await Notifications.getExpoPushTokenAsync({ projectId })).data;
    await api.post('/devices/push-token', { token, platform: Platform.OS === 'ios' ? 'ios' : 'android', appVersion: APP_VERSION, deviceLabel: Device.deviceName ?? Device.modelName ?? undefined });
    currentToken = token;
    return token;
  } catch {
    return null;
  }
}

export async function unregisterPush() {
  if (!currentToken) return;
  try { await api.del('/devices/push-token', { token: currentToken }); } catch { /* signed out anyway */ }
  currentToken = null;
}

/** Calls `open(link)` when the user taps a notification (data.link comes from the API). */
export function onNotificationTap(open: (link: string) => void) {
  if (Platform.OS === 'web') return () => {};
  const sub = Notifications.addNotificationResponseReceivedListener(r => {
    const link = r.notification.request.content.data?.link;
    if (typeof link === 'string') open(link);
  });
  return () => sub.remove();
}

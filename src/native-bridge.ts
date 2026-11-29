import {Capacitor} from '@capacitor/core';
import {App as CapApp} from '@capacitor/app';
import {StatusBar, Style} from '@capacitor/status-bar';
import {LocalNotifications} from '@capacitor/local-notifications';

export interface NativeAlarmItem {
  id: number;
  title: string;
  body: string;
  atMs: number;
  kind?: string;
  channelId?: string;
  extra?: Record<string, string>;
}

export interface EnfNativeBridge {
  isNative: boolean;
  platform: string;
  apiBase: string;
  apiUrl: (endpoint: string) => string;
  syncStatusBar: (isDark: boolean) => Promise<void>;
  ensureNotificationChannel: () => Promise<void>;
  scheduleNativeAlarm: (opts: NativeAlarmItem) => Promise<boolean>;
  scheduleNativeAlarmsBatch: (items: NativeAlarmItem[]) => Promise<number>;
  sendImmediateNativeNotif: (opts: {
    id?: number;
    title: string;
    body: string;
    kind?: string;
    channelId?: string;
    extra?: Record<string, string>;
  }) => Promise<boolean>;
  cancelNativeAlarms: (ids?: number[]) => Promise<void>;
  minimizeApp: () => Promise<void>;
}

declare global {
  interface Window {
    ENF_NATIVE?: EnfNativeBridge;
    ENF_HANDLE_ANDROID_BACK?: () => boolean | 'exit';
    ENF_HANDLE_DEEP_LINK?: (url: string) => void;
    ENF_HANDLE_NATIVE_NOTIF?: (payload: {
      actionId: string;
      url?: string;
      kind?: string;
      medKey?: string;
      uid?: string;
      email?: string;
      focusTag?: string;
    }) => void;
  }
}

const isNative = Capacitor.isNativePlatform();
const platform = Capacitor.getPlatform();

function resolveApiBase(): string {
  try {
    const stored = (localStorage.getItem('enf_api_base') || '').trim();
    if (stored && /^https?:\/\//i.test(stored)) {
      return stored.replace(/\/+$/, '');
    }
  } catch {}
  const envBase = (import.meta.env?.VITE_API_BASE_URL || '').trim();
  if (envBase && /^https?:\/\//i.test(envBase)) {
    return envBase.replace(/\/+$/, '');
  }
  return '';
}

function apiUrl(endpoint: string): string {
  if (/^https?:\/\//i.test(endpoint)) return endpoint;
  const cleanPath = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  if (!isNative) return cleanPath;
  const base = resolveApiBase();
  return base ? `${base}${cleanPath}` : cleanPath;
}

async function syncStatusBar(isDark: boolean): Promise<void> {
  if (!isNative) return;
  try {
    await StatusBar.setOverlaysWebView({overlay: true});
    await StatusBar.setStyle({style: isDark ? Style.Dark : Style.Light});
    if (platform === 'android') {
      await StatusBar.setBackgroundColor({color: isDark ? '#0c0e0f' : '#f4f7f8'});
    }
  } catch {}
}

let channelReady = false;
async function ensureNotificationChannel(): Promise<void> {
  if (!isNative || channelReady) return;
  try {
    const perm = await LocalNotifications.checkPermissions();
    if (perm.display !== 'granted') {
      await LocalNotifications.requestPermissions();
    }
    if (platform === 'android') {
      await LocalNotifications.createChannel({
        id: 'enfapp_alarms',
        name: 'Alarmes e Plantões ENFapp',
        description: 'Alarmes de medicamentos, plantões e vencimentos em alta prioridade mesmo com o app fechado.',
        importance: 5,
        visibility: 1,
        vibration: true,
        lights: true,
        lightColor: '#4cc5b1',
      });
      await LocalNotifications.createChannel({
        id: 'enfapp_adm_alerts',
        name: 'Alertas ADM · ENFapp',
        description: 'Novos cadastros e términos de 7 dias exclusivos da conta ADM Master.',
        importance: 5,
        visibility: 1,
        vibration: true,
        lights: true,
        lightColor: '#8cd827',
      });
    }
    await LocalNotifications.registerActionTypes({
      types: [
        {
          id: 'ENF_MED_ALARM',
          actions: [
            {id: 'taken', title: '✓ Tomei'},
            {id: 'snooze', title: '⏰ Adiar 10 min'},
          ],
        },
        {
          id: 'ENF_ADM_USER',
          actions: [{id: 'open', title: 'Ver usuário'}],
        },
      ],
    }).catch(() => {});
    channelReady = true;
  } catch {}
}

async function scheduleNativeAlarm(opts: NativeAlarmItem): Promise<boolean> {
  const scheduled = await scheduleNativeAlarmsBatch([opts]);
  return scheduled > 0;
}

async function scheduleNativeAlarmsBatch(items: NativeAlarmItem[]): Promise<number> {
  if (!isNative || !Array.isArray(items) || !items.length) return 0;
  try {
    await ensureNotificationChannel();
    const now = Date.now();
    // Limite seguro no Android AlarmManager (~55 alarmes simultâneos futuros ordenados por data)
    const valid = items
      .filter((it) => it && Number(it.atMs) > now + 2000)
      .sort((a, b) => a.atMs - b.atMs)
      .slice(0, 55);
    if (!valid.length) return 0;
    await LocalNotifications.schedule({
      notifications: valid.map((opts, idx) => {
        const isMed = opts.kind === 'med_alarm' || opts.extra?.kind === 'med_alarm';
        const isAdm =
          opts.kind === 'adm_trial_end' ||
          opts.kind === 'adm_new_user' ||
          opts.channelId === 'enfapp_adm_alerts';
        return {
          id: Math.abs(opts.id | 0) || (1000 + idx),
          title: opts.title,
          body: opts.body,
          schedule: {at: new Date(Math.max(now + 2000, opts.atMs)), allowWhileIdle: true},
          channelId: opts.channelId || (isAdm ? 'enfapp_adm_alerts' : 'enfapp_alarms'),
          actionTypeId: isMed ? 'ENF_MED_ALARM' : isAdm ? 'ENF_ADM_USER' : undefined,
          extra: opts.extra || {},
        };
      }),
    });
    return valid.length;
  } catch {
    return 0;
  }
}

async function sendImmediateNativeNotif(opts: {
  id?: number;
  title: string;
  body: string;
  kind?: string;
  channelId?: string;
  extra?: Record<string, string>;
}): Promise<boolean> {
  if (!isNative || !opts || !opts.title) return false;
  try {
    await ensureNotificationChannel();
    const isAdm =
      opts.kind === 'adm_trial_end' ||
      opts.kind === 'adm_new_user' ||
      opts.channelId === 'enfapp_adm_alerts';
    const nid = Math.abs((opts.id ?? Math.floor(Date.now() % 2000000000)) | 0) || 9001;
    await LocalNotifications.schedule({
      notifications: [
        {
          id: nid,
          title: opts.title,
          body: opts.body || '',
          schedule: {at: new Date(Date.now() + 600), allowWhileIdle: true},
          channelId: opts.channelId || (isAdm ? 'enfapp_adm_alerts' : 'enfapp_alarms'),
          actionTypeId: isAdm ? 'ENF_ADM_USER' : undefined,
          extra: opts.extra || {},
        },
      ],
    });
    return true;
  } catch {
    return false;
  }
}

async function cancelNativeAlarms(ids?: number[]): Promise<void> {
  if (!isNative) return;
  try {
    if (Array.isArray(ids) && ids.length) {
      await LocalNotifications.cancel({notifications: ids.map((id) => ({id}))});
      return;
    }
    const pending = await LocalNotifications.getPending();
    if (pending.notifications?.length) {
      await LocalNotifications.cancel({
        notifications: pending.notifications.map((n) => ({id: n.id})),
      });
    }
  } catch {}
}

async function minimizeApp(): Promise<void> {
  if (!isNative) return;
  try {
    await CapApp.minimizeApp();
  } catch {
    try {
      await CapApp.exitApp();
    } catch {}
  }
}

const bridge: EnfNativeBridge = {
  isNative,
  platform,
  get apiBase() {
    return resolveApiBase();
  },
  apiUrl,
  syncStatusBar,
  ensureNotificationChannel,
  scheduleNativeAlarm,
  scheduleNativeAlarmsBatch,
  sendImmediateNativeNotif,
  cancelNativeAlarms,
  minimizeApp,
};

window.ENF_NATIVE = bridge;

if (isNative) {
  document.documentElement.classList.add('is-app-fs', 'is-native-apk');
  if (platform === 'android') {
    document.documentElement.classList.add('is-android-apk');
  }

  // Initial status bar & high-priority alarm channel setup
  const prefersDark =
    document.documentElement.getAttribute('data-theme') !== 'light' &&
    window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  void syncStatusBar(prefersDark);
  void ensureNotificationChannel();

  // Notification tap / action handler (including app woken from closed state)
  LocalNotifications.addListener('localNotificationActionPerformed', (ev) => {
    try {
      const extra = (ev.notification?.extra || {}) as Record<string, string>;
      if (typeof window.ENF_HANDLE_NATIVE_NOTIF === 'function') {
        window.ENF_HANDLE_NATIVE_NOTIF({
          actionId: ev.actionId || 'tap',
          url: extra.url || '',
          kind: extra.kind || '',
          medKey: extra.medKey || '',
          uid: extra.uid || '',
          email: extra.email || '',
          focusTag: extra.focusTag || '',
        });
      }
    } catch {}
  }).catch(() => {});

  // Native Android Gesture Back & Hardware Back Button handling (Android 10–16)
  CapApp.addListener('backButton', ({canGoBack}) => {
    try {
      if (typeof window.ENF_HANDLE_ANDROID_BACK === 'function') {
        const res = window.ENF_HANDLE_ANDROID_BACK();
        if (res === true) return;
        if (res === 'exit') {
          void minimizeApp();
          return;
        }
      }
    } catch {}
    if (canGoBack && window.history.length > 1) {
      window.history.back();
    } else {
      void minimizeApp();
    }
  }).catch(() => {});

  // Deep link handler (enfapp://auth/callback, enfapp://checkout-return)
  CapApp.addListener('appUrlOpen', ({url}) => {
    if (!url) return;
    try {
      if (typeof window.ENF_HANDLE_DEEP_LINK === 'function') {
        window.ENF_HANDLE_DEEP_LINK(url);
      }
    } catch {}
  }).catch(() => {});
}

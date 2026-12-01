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

export interface NativeNotifStatus {
  display: 'granted' | 'denied' | 'prompt';
  exactAlarms: 'granted' | 'denied' | 'prompt';
  batteryUnrestricted: boolean;
  camera: 'granted' | 'denied' | 'prompt';
  microphone: 'granted' | 'denied' | 'prompt';
  pendingCount: number;
}

export interface EnfNativeBridge {
  isNative: boolean;
  platform: string;
  apiBase: string;
  apiUrl: (endpoint: string) => string;
  syncStatusBar: (isDark: boolean) => Promise<void>;
  ensureNotificationChannel: () => Promise<boolean>;
  getNativeNotifStatus: () => Promise<NativeNotifStatus>;
  requestNativeNotifSetup: () => Promise<NativeNotifStatus>;
  requestAllNativePermissions: () => Promise<NativeNotifStatus>;
  requestCameraPermission: () => Promise<boolean>;
  requestMicrophonePermission: () => Promise<boolean>;
  requestBatteryUnrestricted: () => void;
  openExactAlarmSettings: () => Promise<void>;
  openNativeNotifSettings: () => void;
  openAppSettings: () => void;
  scheduleNativeAlarm: (opts: NativeAlarmItem) => Promise<boolean>;
  scheduleNativeAlarmsBatch: (items: NativeAlarmItem[]) => Promise<number>;
  scheduleDelayedTestAlarm: (delaySec?: number) => Promise<boolean>;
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

interface AndroidNativeBridge {
  isIgnoringBatteryOptimizations?: () => boolean;
  requestIgnoreBatteryOptimizations?: () => void;
  canScheduleExactAlarms?: () => boolean;
  openExactAlarmSettings?: () => void;
  openNotificationSettings?: () => void;
  openAppSettings?: () => void;
  hasNotificationPermission?: () => boolean;
  hasCameraPermission?: () => boolean;
  hasMicrophonePermission?: () => boolean;
  requestCameraPermission?: () => void;
  requestMicrophonePermission?: () => void;
  requestAllRuntimePermissions?: () => void;
  syncAlarms?: (json: string) => void;
}

declare global {
  interface Window {
    ENF_NATIVE?: EnfNativeBridge;
    AndroidBridge?: AndroidNativeBridge;
    _nativeNotifStatus?: NativeNotifStatus;
    ENF_HANDLE_ANDROID_BACK?: () => boolean | 'exit';
    ENF_HANDLE_DEEP_LINK?: (url: string) => void;
    ENF_ON_APP_STATE?: (isActive: boolean) => void;
    ENF_ON_NATIVE_NOTIF_RECEIVED?: (payload: {
      title: string;
      body: string;
      kind?: string;
      medKey?: string;
      url?: string;
    }) => void;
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
async function ensureNotificationChannel(): Promise<boolean> {
  if (!isNative) return false;
  try {
    let perm = await LocalNotifications.checkPermissions();
    if (perm.display !== 'granted') {
      perm = await LocalNotifications.requestPermissions();
    }
    const granted = perm.display === 'granted';
    if (!granted) {
      channelReady = false;
      return false;
    }
    if (channelReady) return true;
    if (platform === 'android') {
      await LocalNotifications.createChannel({
        id: 'enfapp_alarms',
        name: 'Alarmes e Plantões ENFapp',
        description:
          'Alarmes de medicamentos, plantões, contas e lembretes em alta prioridade mesmo com o app fechado.',
        importance: 5,
        visibility: 1,
        sound: 'default',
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
        sound: 'default',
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
        {
          id: 'ENF_WA_COMPLETE',
          actions: [{id: 'open', title: 'Cadastrar WhatsApp'}],
        },
      ],
    }).catch(() => {});
    channelReady = true;
    return true;
  } catch {
    return false;
  }
}

async function getNativeNotifStatus(): Promise<NativeNotifStatus> {
  const fallback: NativeNotifStatus = {
    display: 'prompt',
    exactAlarms: 'granted',
    batteryUnrestricted: true,
    camera: 'prompt',
    microphone: 'prompt',
    pendingCount: 0,
  };
  if (!isNative) return fallback;
  try {
    const perm = await LocalNotifications.checkPermissions();
    let display: 'granted' | 'denied' | 'prompt' =
      perm.display === 'granted' ? 'granted' : perm.display === 'denied' ? 'denied' : 'prompt';
    if (
      platform === 'android' &&
      display !== 'granted' &&
      typeof window.AndroidBridge?.hasNotificationPermission === 'function' &&
      window.AndroidBridge.hasNotificationPermission()
    ) {
      display = 'granted';
    }

    let exactAlarms: 'granted' | 'denied' | 'prompt' = 'granted';
    if (platform === 'android') {
      try {
        if (typeof window.AndroidBridge?.canScheduleExactAlarms === 'function') {
          exactAlarms = window.AndroidBridge.canScheduleExactAlarms() ? 'granted' : 'denied';
        } else if (typeof LocalNotifications.checkExactNotificationSetting === 'function') {
          const ex = await LocalNotifications.checkExactNotificationSetting();
          exactAlarms =
            ex.exact_alarm === 'granted'
              ? 'granted'
              : ex.exact_alarm === 'denied'
                ? 'denied'
                : 'prompt';
        }
      } catch {}
    }

    let batteryUnrestricted = true;
    if (platform === 'android') {
      try {
        if (typeof window.AndroidBridge?.isIgnoringBatteryOptimizations === 'function') {
          batteryUnrestricted = !!window.AndroidBridge.isIgnoringBatteryOptimizations();
        }
      } catch {}
    }

    let camera: 'granted' | 'denied' | 'prompt' = 'prompt';
    let microphone: 'granted' | 'denied' | 'prompt' = 'prompt';
    if (platform === 'android') {
      try {
        if (typeof window.AndroidBridge?.hasCameraPermission === 'function') {
          camera = window.AndroidBridge.hasCameraPermission() ? 'granted' : 'prompt';
        }
        if (typeof window.AndroidBridge?.hasMicrophonePermission === 'function') {
          microphone = window.AndroidBridge.hasMicrophonePermission() ? 'granted' : 'prompt';
        }
      } catch {}
    }

    let pendingCount = 0;
    try {
      const pend = await LocalNotifications.getPending();
      pendingCount = Array.isArray(pend.notifications) ? pend.notifications.length : 0;
    } catch {}

    const status: NativeNotifStatus = {
      display,
      exactAlarms,
      batteryUnrestricted,
      camera,
      microphone,
      pendingCount,
    };
    window._nativeNotifStatus = status;
    try {
      window.dispatchEvent(new Event('enf-native-notif-status'));
    } catch {}
    return status;
  } catch {
    window._nativeNotifStatus = fallback;
    try {
      window.dispatchEvent(new Event('enf-native-notif-status'));
    } catch {}
    return fallback;
  }
}

async function requestNativeNotifSetup(): Promise<NativeNotifStatus> {
  if (!isNative) return getNativeNotifStatus();
  await ensureNotificationChannel();
  return getNativeNotifStatus();
}

async function requestAllNativePermissions(): Promise<NativeNotifStatus> {
  if (!isNative) return getNativeNotifStatus();
  await ensureNotificationChannel();
  if (platform === 'android') {
    try {
      window.AndroidBridge?.requestAllRuntimePermissions?.();
    } catch {}
    await new Promise((r) => setTimeout(r, 450));
  }
  return getNativeNotifStatus();
}

async function requestCameraPermission(): Promise<boolean> {
  if (!isNative || platform !== 'android') return false;
  try {
    if (window.AndroidBridge?.hasCameraPermission?.()) return true;
    window.AndroidBridge?.requestCameraPermission?.();
    await new Promise((r) => setTimeout(r, 400));
    const st = await getNativeNotifStatus();
    return st.camera === 'granted';
  } catch {
    return false;
  }
}

async function requestMicrophonePermission(): Promise<boolean> {
  if (!isNative || platform !== 'android') return false;
  try {
    if (window.AndroidBridge?.hasMicrophonePermission?.()) return true;
    window.AndroidBridge?.requestMicrophonePermission?.();
    await new Promise((r) => setTimeout(r, 400));
    const st = await getNativeNotifStatus();
    return st.microphone === 'granted';
  } catch {
    return false;
  }
}

function requestBatteryUnrestricted(): void {
  if (!isNative || platform !== 'android') return;
  try {
    window.AndroidBridge?.requestIgnoreBatteryOptimizations?.();
  } catch {}
}

async function openExactAlarmSettings(): Promise<void> {
  if (!isNative || platform !== 'android') return;
  try {
    if (typeof window.AndroidBridge?.openExactAlarmSettings === 'function') {
      window.AndroidBridge.openExactAlarmSettings();
      return;
    }
    if (typeof LocalNotifications.changeExactNotificationSetting === 'function') {
      await LocalNotifications.changeExactNotificationSetting();
    }
  } catch {}
}

function openNativeNotifSettings(): void {
  if (!isNative || platform !== 'android') return;
  try {
    window.AndroidBridge?.openNotificationSettings?.();
  } catch {}
}

function openAppSettings(): void {
  if (!isNative || platform !== 'android') return;
  try {
    window.AndroidBridge?.openAppSettings?.();
  } catch {}
}

async function scheduleNativeAlarm(opts: NativeAlarmItem): Promise<boolean> {
  const scheduled = await scheduleNativeAlarmsBatch([opts]);
  return scheduled > 0;
}

async function scheduleNativeAlarmsBatch(items: NativeAlarmItem[]): Promise<number> {
  if (!isNative || !Array.isArray(items) || !items.length) return 0;
  try {
    const ok = await ensureNotificationChannel();
    if (!ok) return 0;
    const now = Date.now();
    // Limite seguro no Android AlarmManager (~60 alarmes futuros ordenados por data, com precisão de segundos)
    const valid = items
      .filter((it) => it && Number(it.atMs) > now + 250)
      .sort((a, b) => a.atMs - b.atMs)
      .slice(0, 60);
    if (!valid.length) return 0;
    await LocalNotifications.schedule({
      notifications: valid.map((opts, idx) => {
        const isMed = opts.kind === 'med_alarm' || opts.extra?.kind === 'med_alarm';
        const isWa =
          opts.kind === 'complete_whatsapp' || opts.extra?.kind === 'complete_whatsapp';
        const isAdm =
          opts.kind === 'adm_trial_end' ||
          opts.kind === 'adm_new_user' ||
          opts.channelId === 'enfapp_adm_alerts';
        return {
          id: Math.abs(opts.id | 0) || 1000 + idx,
          title: opts.title,
          body: opts.body,
          schedule: {at: new Date(Math.max(now + 300, opts.atMs)), allowWhileIdle: true},
          channelId: opts.channelId || (isAdm ? 'enfapp_adm_alerts' : 'enfapp_alarms'),
          actionTypeId: isMed
            ? 'ENF_MED_ALARM'
            : isAdm
              ? 'ENF_ADM_USER'
              : isWa
                ? 'ENF_WA_COMPLETE'
                : undefined,
          autoCancel: true,
          extra: opts.extra || {},
        };
      }),
    });
    return valid.length;
  } catch {
    return 0;
  }
}

async function scheduleDelayedTestAlarm(delaySec = 5): Promise<boolean> {
  if (!isNative) return false;
  try {
    const ok = await ensureNotificationChannel();
    if (!ok) return false;
    const sec = Math.max(2, Math.min(60, Number(delaySec) || 5));
    await LocalNotifications.schedule({
      notifications: [
        {
          id: 980501,
          title: '⏰ Alarme de teste · ENFapp Android',
          body: 'Alarmes em segundo plano e com app fechado funcionando perfeitamente!',
          schedule: {at: new Date(Date.now() + sec * 1000), allowWhileIdle: true},
          channelId: 'enfapp_alarms',
          autoCancel: true,
          extra: {url: '/?tab=plantoes', kind: 'test_alarm'},
        },
      ],
    });
    return true;
  } catch {
    return false;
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
    const ok = await ensureNotificationChannel();
    if (!ok) return false;
    const isMed = opts.kind === 'med_alarm' || opts.extra?.kind === 'med_alarm';
    const isAdm =
      opts.kind === 'adm_trial_end' ||
      opts.kind === 'adm_new_user' ||
      opts.channelId === 'enfapp_adm_alerts';
    const isWa =
      opts.kind === 'complete_whatsapp' || opts.extra?.kind === 'complete_whatsapp';
    const nid = Math.abs((opts.id ?? Math.floor(Date.now() % 2000000000)) | 0) || 9001;
    await LocalNotifications.schedule({
      notifications: [
        {
          id: nid,
          title: opts.title,
          body: opts.body || '',
          schedule: {at: new Date(Date.now() + 80), allowWhileIdle: true},
          channelId: opts.channelId || (isAdm ? 'enfapp_adm_alerts' : 'enfapp_alarms'),
          actionTypeId: isMed
            ? 'ENF_MED_ALARM'
            : isAdm
              ? 'ENF_ADM_USER'
              : isWa
                ? 'ENF_WA_COMPLETE'
                : undefined,
          autoCancel: true,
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
    const toCancel = (pending.notifications || []).filter((n) => n.id !== 980501);
    if (toCancel.length) {
      await LocalNotifications.cancel({
        notifications: toCancel.map((n) => ({id: n.id})),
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
  getNativeNotifStatus,
  requestNativeNotifSetup,
  requestAllNativePermissions,
  requestCameraPermission,
  requestMicrophonePermission,
  requestBatteryUnrestricted,
  openExactAlarmSettings,
  openNativeNotifSettings,
  openAppSettings,
  scheduleNativeAlarm,
  scheduleNativeAlarmsBatch,
  scheduleDelayedTestAlarm,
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
  void ensureNotificationChannel().then(() => getNativeNotifStatus()).catch(() => {});

  window.addEventListener('enf-native-perms-changed', () => {
    void getNativeNotifStatus();
  });

  // Re-sync native alarms whenever app enters background or returns to foreground
  CapApp.addListener('appStateChange', ({isActive}) => {
    if (isActive) void getNativeNotifStatus();
    try {
      if (typeof window.ENF_ON_APP_STATE === 'function') {
        window.ENF_ON_APP_STATE(isActive);
      }
    } catch {}
  }).catch(() => {});

  // Foreground notification delivery (ensure sound/UI fires immediately while app is open)
  LocalNotifications.addListener('localNotificationReceived', (notification) => {
    try {
      const extra = (notification?.extra || {}) as Record<string, string>;
      if (typeof window.ENF_ON_NATIVE_NOTIF_RECEIVED === 'function') {
        window.ENF_ON_NATIVE_NOTIF_RECEIVED({
          title: notification?.title || '',
          body: notification?.body || '',
          kind: extra.kind || '',
          medKey: extra.medKey || '',
          url: extra.url || '',
        });
      }
    } catch {}
  }).catch(() => {});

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

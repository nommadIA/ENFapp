import fs from 'fs';
import path from 'path';
import {fileURLToPath} from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const androidDir = path.join(rootDir, 'android');
const appMainDir = path.join(androidDir, 'app', 'src', 'main');
const manifestPath = path.join(appMainDir, 'AndroidManifest.xml');

if (!fs.existsSync(androidDir) || !fs.existsSync(manifestPath)) {
  console.log('[prepare-android] Pasta android/ ainda não foi inicializada.');
  console.log('Execute primeiro: npx cap add android');
  process.exit(0);
}

// 1. Patch AndroidManifest.xml with required permissions, hardware features, and enfapp:// deep links
let manifest = fs.readFileSync(manifestPath, 'utf8');

const requiredPermissions = [
  'android.permission.INTERNET',
  'android.permission.ACCESS_NETWORK_STATE',
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.SCHEDULE_EXACT_ALARM',
  'android.permission.USE_EXACT_ALARM',
  'android.permission.VIBRATE',
  'android.permission.WAKE_LOCK',
  'android.permission.RECEIVE_BOOT_COMPLETED',
  'android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS',
  'android.permission.RECORD_AUDIO',
  'android.permission.MODIFY_AUDIO_SETTINGS',
  'android.permission.CAMERA',
];

for (const perm of requiredPermissions) {
  if (!manifest.includes(perm)) {
    manifest = manifest.replace(
      '<application',
      `    <uses-permission android:name="${perm}" />\n    <application`
    );
  }
}

const optionalFeatures = [
  '<uses-feature android:name="android.hardware.camera" android:required="false" />',
  '<uses-feature android:name="android.hardware.microphone" android:required="false" />',
];
for (const feat of optionalFeatures) {
  if (!manifest.includes(feat)) {
    manifest = manifest.replace('<application', `    ${feat}\n    <application`);
  }
}

// Ensure HTTPS-only (no cleartext), hardware acceleration & Android 13+ Predictive Back Gesture
if (!manifest.includes('android:usesCleartextTraffic')) {
  manifest = manifest.replace('<application', '<application android:usesCleartextTraffic="false"');
}
if (!manifest.includes('android:enableOnBackInvokedCallback')) {
  manifest = manifest.replace('<application', '<application android:enableOnBackInvokedCallback="true"');
}

// Add custom URL scheme deep link (enfapp://auth/callback & enfapp://checkout-return)
if (!manifest.includes('android:scheme="enfapp"')) {
  const deepLinkIntent = `
            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="enfapp" />
            </intent-filter>`;
  manifest = manifest.replace('</activity>', `${deepLinkIntent}\n        </activity>`);
}

if (/android:allowBackup\s*=\s*"[^"]*"/.test(manifest)) {
  manifest = manifest.replace(/android:allowBackup\s*=\s*"[^"]*"/, 'android:allowBackup="false"');
} else {
  manifest = manifest.replace('<application', '<application android:allowBackup="false"');
}
fs.writeFileSync(manifestPath, manifest, 'utf8');
console.log('[prepare-android] AndroidManifest.xml atualizado com permissões, Predictive Back e deep link enfapp:// ✓');

// 2. Patch MainActivity.java to auto-grant WebView camera & microphone requests, edge-to-edge gesture bar & native background alarm bridge
const mainActivityPath = path.join(
  appMainDir,
  'java',
  'br',
  'com',
  'enfapp',
  'app',
  'MainActivity.java'
);

if (fs.existsSync(mainActivityPath)) {
  const mainActivityCode = `package br.com.enfapp.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.AlarmManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.Settings;
import android.view.View;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebView;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.core.view.WindowCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;
import java.util.ArrayList;
import java.util.List;

public class MainActivity extends BridgeActivity {
    private static final int REQ_MEDIA_PERMS = 4021;
    private PermissionRequest pendingWebPermissionRequest = null;

    @SuppressLint("JavascriptInterface")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        getWindow().setNavigationBarColor(Color.TRANSPARENT);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            getWindow().setNavigationBarContrastEnforced(false);
        }

        if (this.bridge != null && this.bridge.getWebView() != null) {
            WebView wv = this.bridge.getWebView();
            wv.setOverScrollMode(View.OVER_SCROLL_NEVER);
            wv.setVerticalScrollBarEnabled(false);
            wv.addJavascriptInterface(new EnfAndroidBridge(), "AndroidBridge");
            wv.setWebChromeClient(new BridgeWebChromeClient(this.bridge) {
                @Override
                public void onPermissionRequest(final PermissionRequest request) {
                    runOnUiThread(() -> handleWebPermissionRequest(request));
                }
            });
        }
    }

    public class EnfAndroidBridge {
        @JavascriptInterface
        public boolean isIgnoringBatteryOptimizations() {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true;
            try {
                PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                return pm != null && pm.isIgnoringBatteryOptimizations(getPackageName());
            } catch (Exception e) {
                return false;
            }
        }

        @JavascriptInterface
        public void requestIgnoreBatteryOptimizations() {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return;
            runOnUiThread(() -> {
                try {
                    PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                    if (pm != null && !pm.isIgnoringBatteryOptimizations(getPackageName())) {
                        Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                        intent.setData(Uri.parse("package:" + getPackageName()));
                        startActivity(intent);
                    }
                } catch (Exception e) {
                    try {
                        startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
                    } catch (Exception ignored) {}
                }
            });
        }

        @JavascriptInterface
        public boolean canScheduleExactAlarms() {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true;
            try {
                AlarmManager am = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
                return am != null && am.canScheduleExactAlarms();
            } catch (Exception e) {
                return true;
            }
        }

        @JavascriptInterface
        public void openExactAlarmSettings() {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return;
            runOnUiThread(() -> {
                try {
                    Intent intent = new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM);
                    intent.setData(Uri.parse("package:" + getPackageName()));
                    startActivity(intent);
                } catch (Exception e) {
                    openNotificationSettings();
                }
            });
        }

        @JavascriptInterface
        public void openNotificationSettings() {
            runOnUiThread(() -> {
                try {
                    Intent intent = new Intent();
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        intent.setAction(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
                        intent.putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName());
                    } else {
                        intent.setAction(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                        intent.setData(Uri.parse("package:" + getPackageName()));
                    }
                    startActivity(intent);
                } catch (Exception ignored) {}
            });
        }
    }

    private void handleWebPermissionRequest(PermissionRequest request) {
        List<String> needed = new ArrayList<>();
        for (String res : request.getResources()) {
            if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res)) {
                if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                    needed.add(Manifest.permission.RECORD_AUDIO);
                }
            } else if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(res)) {
                if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
                    needed.add(Manifest.permission.CAMERA);
                }
            }
        }
        if (needed.isEmpty()) {
            request.grant(request.getResources());
        } else {
            pendingWebPermissionRequest = request;
            ActivityCompat.requestPermissions(this, needed.toArray(new String[0]), REQ_MEDIA_PERMS);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_MEDIA_PERMS && pendingWebPermissionRequest != null) {
            boolean allGranted = grantResults.length > 0;
            for (int r : grantResults) {
                if (r != PackageManager.PERMISSION_GRANTED) {
                    allGranted = false;
                    break;
                }
            }
            if (allGranted) {
                pendingWebPermissionRequest.grant(pendingWebPermissionRequest.getResources());
            } else {
                pendingWebPermissionRequest.deny();
            }
            pendingWebPermissionRequest = null;
        }
    }
}
`;
  fs.writeFileSync(mainActivityPath, mainActivityCode, 'utf8');
  console.log('[prepare-android] MainActivity.java configurado (edge-to-edge + câmera/mic + bridge de alarmes e bateria) ✓');
}

// 3. Sync dark splash & theme colors
const valuesDir = path.join(appMainDir, 'res', 'values');
fs.mkdirSync(valuesDir, {recursive: true});
const colorsPath = path.join(valuesDir, 'colors.xml');
const colorsXml = `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="colorPrimary">#0c0e0f</color>
    <color name="colorPrimaryDark">#0c0e0f</color>
    <color name="colorAccent">#4cc5b1</color>
</resources>
`;
fs.writeFileSync(colorsPath, colorsXml, 'utf8');

// 4. Copy ENFapp icons into Android mipmap launcher folders
const iconAny = path.join(rootDir, 'public', 'icon-512.png');
const iconMaskable = path.join(rootDir, 'public', 'icon-maskable-512.png');
const mipmapDensities = ['mipmap-mdpi', 'mipmap-hdpi', 'mipmap-xhdpi', 'mipmap-xxhdpi', 'mipmap-xxxhdpi'];

if (fs.existsSync(iconAny)) {
  for (const density of mipmapDensities) {
    const dir = path.join(appMainDir, 'res', density);
    if (fs.existsSync(dir)) {
      fs.copyFileSync(iconAny, path.join(dir, 'ic_launcher.png'));
      fs.copyFileSync(iconAny, path.join(dir, 'ic_launcher_round.png'));
      if (fs.existsSync(iconMaskable)) {
        fs.copyFileSync(iconMaskable, path.join(dir, 'ic_launcher_foreground.png'));
      }
    }
  }
  console.log('[prepare-android] Ícones do launcher Android atualizados ✓');
}

// 5. Sync versionName in android/app/build.gradle from index.html APP_VERSION
const gradlePath = path.join(androidDir, 'app', 'build.gradle');
const htmlPath = path.join(rootDir, 'index.html');
if (fs.existsSync(gradlePath) && fs.existsSync(htmlPath)) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const verMatch = html.match(/APP_VERSION\s*=\s*['"]([^'"]+)['"]/);
  if (verMatch) {
    const ver = verMatch[1];
    const parts = ver.split('.').map((n) => parseInt(n, 10) || 0);
    const code = (parts[0] || 1) * 10000 + (parts[1] || 0) * 100 + (parts[2] || 0);
    let gradle = fs.readFileSync(gradlePath, 'utf8');
    gradle = gradle.replace(/versionCode\s+\d+/, `versionCode ${code}`);
    gradle = gradle.replace(/versionName\s+"[^"]+"/, `versionName "${ver}"`);
    fs.writeFileSync(gradlePath, gradle, 'utf8');
    console.log(`[prepare-android] Versão sincronizada no Gradle: ${ver} (versionCode ${code}) ✓`);
  }
}

console.log('[prepare-android] Projeto Android pronto para gerar APK!');

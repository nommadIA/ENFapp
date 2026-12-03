import fs from 'fs';
import path from 'path';
import {fileURLToPath} from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const publicDir = path.join(rootDir, 'public');
const enfPublicDir = path.join(rootDir, 'enfapp', 'public');

function copyDirSync(src, dest) {
  fs.mkdirSync(dest, {recursive: true});
  for (const entry of fs.readdirSync(src, {withFileTypes: true})) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirSync(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.mkdirSync(path.dirname(destPath), {recursive: true});
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

if (!fs.existsSync(enfPublicDir)) {
  console.log('[sync-deploy] enfapp/public not found — skipping static mirror.');
  process.exit(0);
}

// 1. Sync compiled production index.html and bundled assets (fallback to root index.html)
const distDir = path.join(rootDir, 'dist');
const distIndex = path.join(distDir, 'index.html');
fs.copyFileSync(
  fs.existsSync(distIndex) ? distIndex : path.join(rootDir, 'index.html'),
  path.join(enfPublicDir, 'index.html')
);
const distAssets = path.join(distDir, 'assets');
if (fs.existsSync(distAssets)) {
  const dstAssets = path.join(enfPublicDir, 'assets');
  if (fs.existsSync(dstAssets)) fs.rmSync(dstAssets, {recursive: true, force: true});
  copyDirSync(distAssets, dstAssets);
}
const distSrcAssets = path.join(distDir, 'src');
if (fs.existsSync(distSrcAssets)) {
  const dstSrcAssets = path.join(enfPublicDir, 'src');
  if (fs.existsSync(dstSrcAssets)) fs.rmSync(dstSrcAssets, {recursive: true, force: true});
  copyDirSync(distSrcAssets, dstSrcAssets);
}
const distSrcAssets = path.join(distDir, 'src');
if (fs.existsSync(distSrcAssets)) {
  const dstSrcAssets = path.join(enfPublicDir, 'src');
  if (fs.existsSync(dstSrcAssets)) fs.rmSync(dstSrcAssets, {recursive: true, force: true});
  copyDirSync(distSrcAssets, dstSrcAssets);
}

// 2. Sync PWA & deploy files from public/ into enfapp/public/
const filesToMirror = [
  'manifest.webmanifest',
  'sw.js',
  '_redirects',
  'icon.svg',
  'icon-192.png',
  'icon-512.png',
  'icon-maskable-192.png',
  'icon-maskable-512.png',
  'apple-touch-icon.png',
  'apple-touch-icon-167x167.png',
  'apple-touch-icon-152x152.png',
];

for (const file of filesToMirror) {
  const src = path.join(publicDir, file);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(enfPublicDir, file));
  }
}

// 3. Mirror auth/callback and .well-known directories
for (const dirName of ['auth', '.well-known']) {
  const srcDir = path.join(publicDir, dirName);
  const dstDir = path.join(enfPublicDir, dirName);
  if (fs.existsSync(srcDir)) {
    copyDirSync(srcDir, dstDir);
  }
}

console.log('[sync-deploy] Synced index.html and PWA assets to enfapp/public ✓');

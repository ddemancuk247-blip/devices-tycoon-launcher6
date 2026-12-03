const { app, BrowserWindow, ipcMain, net } = require('electron');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const yauzl = require('yauzl');

const VERSION_URL =
  'https://raw.githubusercontent.com/ddemancuk247-blip/devices-tycoon-launcher2/main/version.json';
const EXE_NAME = 'DevicesTycoon.exe';
const MAX_MANIFEST_BYTES = 1024 * 1024;

let mainWindow = null;
let operation = null;

function getBaseDir() {
  if (process.env.PORTABLE_EXECUTABLE_DIR) {
    return process.env.PORTABLE_EXECUTABLE_DIR;
  }
  if (app.isPackaged) {
    return path.dirname(process.execPath);
  }
  return __dirname;
}

function getGameDir() {
  return path.join(getBaseDir(), 'game');
}

function getStatePath() {
  return path.join(getBaseDir(), 'install-state.json');
}

function readState() {
  try {
    const raw = fs.readFileSync(getStatePath(), 'utf8');
    const data = JSON.parse(raw);
    if (!data || typeof data.version !== 'string') return null;
    return data;
  } catch {
    return null;
  }
}

function writeState(version) {
  const payload = {
    version,
    installedAt: new Date().toISOString(),
  };
  fs.writeFileSync(getStatePath(), JSON.stringify(payload, null, 2), 'utf8');
}

function sendProgress(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('launcher:progress', payload);
  }
}

function assertHttps(urlString) {
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new Error('Некоректна адреса завантаження');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Завантаження дозволене лише через HTTPS');
  }
  return parsed.toString();
}

function requestBuffer(url, { timeoutMs, maxBytes }) {
  return new Promise((resolve, reject) => {
    const request = net.request(url);
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };
    const timer = setTimeout(() => {
      request.abort();
      fail(new Error('Час очікування відповіді вичерпано'));
    }, timeoutMs);

    request.on('response', (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        fail(new Error(`Сервер відповів кодом HTTP ${response.statusCode}`));
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (maxBytes && size > maxBytes) {
          request.abort();
          fail(new Error('Файл version.json завеликий'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(Buffer.concat(chunks));
      });
      response.on('error', fail);
    });
    request.on('error', (error) => {
      if (error && error.message && /aborted/i.test(error.message) && settled) return;
      fail(error);
    });
    request.end();
  });
}

async function fetchManifest() {
  const buffer = await requestBuffer(VERSION_URL, {
    timeoutMs: 20000,
    maxBytes: MAX_MANIFEST_BYTES,
  });
  let manifest;
  try {
    manifest = JSON.parse(buffer.toString('utf8'));
  } catch {
    throw new Error('version.json має некоректний формат');
  }
  if (!manifest || typeof manifest.version !== 'string' || !manifest.version.trim()) {
    throw new Error('У version.json немає номера версії');
  }
  if (!Array.isArray(manifest.news)) manifest.news = [];
  manifest.version = manifest.version.trim();
  return manifest;
}

function downloadFile(url, destination, onProgress) {
  const safeUrl = assertHttps(url);
  return new Promise((resolve, reject) => {
    const request = net.request(safeUrl);
    let settled = false;
    let received = 0;
    let lastReport = 0;
    let file = null;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(stall);
      if (file) file.destroy();
      reject(error);
    };

    const stall = setTimeout(() => {
      request.abort();
      fail(new Error('Завантаження зупинилося: немає даних від сервера'));
    }, 60000);

    request.on('response', (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        fail(new Error(`Завантаження не вдалося: HTTP ${response.statusCode}`));
        return;
      }

      const total = Number(response.headers['content-length'] || 0);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      file = fs.createWriteStream(destination);

      const report = (force) => {
        const now = Date.now();
        if (!force && now - lastReport < 120) return;
        lastReport = now;
        const percent = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : null;
        onProgress({ received, total, percent });
      };

      response.on('data', (chunk) => {
        received += chunk.length;
        stall.refresh();
        if (!file.write(chunk)) {
          response.pause();
          file.once('drain', () => response.resume());
        }
        report(false);
      });

      response.on('end', () => {
        file.end(() => {
          if (settled) return;
          settled = true;
          clearTimeout(stall);
          report(true);
          resolve({ received, total });
        });
      });

      response.on('error', (error) => {
        fail(error);
      });
      file.on('error', (error) => {
        request.abort();
        fail(error);
      });
    });

    request.on('error', (error) => {
      if (error && error.message && /aborted/i.test(error.message) && settled) return;
      fail(error);
    });
    request.end();
  });
}

function isZipFile(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const header = Buffer.alloc(4);
    const read = fs.readSync(fd, header, 0, 4, 0);
    return read >= 2 && header[0] === 0x50 && header[1] === 0x4b;
  } finally {
    fs.closeSync(fd);
  }
}

function extractZip(zipPath, destination) {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (error, zipfile) => {
      if (error) {
        reject(error);
        return;
      }

      const root = path.resolve(destination);
      fs.mkdirSync(root, { recursive: true });
      let pending = 0;
      let ended = false;
      let settled = false;

      const fail = (err) => {
        if (settled) return;
        settled = true;
        try {
          zipfile.close();
        } catch {
          // Архів уже закрито.
        }
        reject(err);
      };

      const finishIfDone = () => {
        if (settled || !ended || pending !== 0) return;
        settled = true;
        resolve();
      };

      zipfile.on('error', fail);
      zipfile.on('end', () => {
        ended = true;
        finishIfDone();
      });

      zipfile.on('entry', (entry) => {
        const rawName = String(entry.fileName || '').replace(/\\/g, '/');
        if (!rawName || rawName.includes('\0') || rawName.includes(':')) {
          fail(new Error('Архів містить некоректний шлях'));
          return;
        }

        const target = path.resolve(root, rawName);
        const relative = path.relative(root, target);
        if (relative.startsWith('..') || path.isAbsolute(relative)) {
          fail(new Error('Архів містить небезпечний шлях'));
          return;
        }

        const unixMode = (entry.externalFileAttributes >> 16) & 0o170000;
        const isDirectory = rawName.endsWith('/') || unixMode === 0o040000;
        if (isDirectory) {
          fs.mkdirSync(target, { recursive: true });
          zipfile.readEntry();
          return;
        }

        pending += 1;
        fs.mkdirSync(path.dirname(target), { recursive: true });
        zipfile.openReadStream(entry, (streamError, stream) => {
          if (streamError) {
            fail(streamError);
            return;
          }
          const output = fs.createWriteStream(target);
          stream.on('error', fail);
          output.on('error', fail);
          output.on('finish', () => {
            pending -= 1;
            zipfile.readEntry();
            finishIfDone();
          });
          stream.pipe(output);
        });
      });

      zipfile.readEntry();
    });
  });
}

function findGameExecutables(directory, depth = 0, found = []) {
  if (depth > 5 || !fs.existsSync(directory)) return found;
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      findGameExecutables(fullPath, depth + 1, found);
    } else if (entry.isFile() && entry.name.toLowerCase() === EXE_NAME.toLowerCase()) {
      found.push(fullPath);
    }
  }
  return found;
}

function locateInstalledExe() {
  const matches = findGameExecutables(getGameDir());
  matches.sort((a, b) => a.length - b.length);
  return matches[0] || null;
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function expectedChecksum(manifest) {
  const checksums = manifest.checksums || {};
  const raw = checksums[EXE_NAME] ?? checksums[EXE_NAME.toLowerCase()];
  return String(raw || '').trim().toLowerCase();
}

async function removePath(target) {
  await fs.promises.rm(target, { recursive: true, force: true });
}

async function installGame() {
  const manifest = await fetchManifest();
  const downloadUrl = assertHttps(manifest.downloadUrl || '');
  const baseDir = getBaseDir();
  const cacheDir = path.join(baseDir, '.cache');
  const zipPath = path.join(cacheDir, 'game.zip');
  const stagingDir = path.join(baseDir, 'game-staging');
  const gameDir = getGameDir();

  await removePath(stagingDir);
  await removePath(zipPath);
  fs.mkdirSync(cacheDir, { recursive: true });

  sendProgress({
    phase: 'download',
    label: 'Завантаження гри…',
    received: 0,
    total: 0,
    percent: 0,
  });

  try {
    await downloadFile(downloadUrl, zipPath, ({ received, total, percent }) => {
      sendProgress({
        phase: 'download',
        label: 'Завантаження гри…',
        received,
        total,
        percent,
      });
    });

    if (!fs.existsSync(zipPath) || fs.statSync(zipPath).size < 4 || !isZipFile(zipPath)) {
      throw new Error('Завантажений файл не є ZIP-архівом');
    }

    sendProgress({
      phase: 'extract',
      label: 'Розпакування…',
      received: 0,
      total: 0,
      percent: null,
    });

    await extractZip(zipPath, stagingDir);
    const matches = findGameExecutables(stagingDir);
    matches.sort((a, b) => a.length - b.length);
    const stagedExe = matches[0];
    if (!stagedExe) {
      throw new Error('У архіві немає файлу DevicesTycoon.exe');
    }

    const stagedRoot = path.dirname(stagedExe);
    try {
      await removePath(gameDir);
    } catch {
      throw new Error('Не вдалося замінити папку game. Закрийте гру і повторіть встановлення.');
    }

    if (path.resolve(stagedRoot) === path.resolve(stagingDir)) {
      await fs.promises.rename(stagingDir, gameDir);
    } else {
      await fs.promises.rename(stagedRoot, gameDir);
      await removePath(stagingDir);
    }

    writeState(manifest.version);
    sendProgress({
      phase: 'done',
      label: 'Встановлення завершено',
      received: 1,
      total: 1,
      percent: 100,
    });
    return { version: manifest.version };
  } catch (error) {
    await removePath(stagingDir);
    await removePath(zipPath);
    throw error;
  } finally {
    if (fs.existsSync(zipPath)) {
      await removePath(zipPath);
    }
  }
}

async function playGame() {
  const manifest = await fetchManifest();
  const local = readState();
  const exePath = locateInstalledExe();

  if (!exePath || !local || local.version !== manifest.version) {
    throw new Error('Спочатку встановіть або оновіть гру');
  }

  const expected = expectedChecksum(manifest);
  if (!/^[a-f0-9]{64}$/.test(expected)) {
    throw new Error(
      'У version.json немає коректного SHA-256 для DevicesTycoon.exe. Запуск скасовано.'
    );
  }

  sendProgress({
    phase: 'verify',
    label: 'Перевірка SHA-256…',
    received: 0,
    total: 0,
    percent: null,
  });

  const actual = await sha256File(exePath);
  if (actual !== expected) {
    throw new Error(
      'Хеш DevicesTycoon.exe не збігається з version.json. Файл пошкоджено або підмінено. Запуск скасовано.'
    );
  }

  const child = spawn(exePath, [], {
    cwd: path.dirname(exePath),
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();

  sendProgress({
    phase: 'done',
    label: 'Гру запущено',
    received: 1,
    total: 1,
    percent: 100,
  });
}

async function getState() {
  const manifest = await fetchManifest();
  const local = readState();
  const exePath = locateInstalledExe();
  let action = 'install';
  if (exePath && local && local.version === manifest.version) {
    action = 'play';
  } else if (exePath || local) {
    action = 'update';
  }

  return {
    action,
    remoteVersion: manifest.version,
    localVersion: local ? local.version : null,
    news: manifest.news
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({
        date: String(item.date || ''),
        title: String(item.title || ''),
        text: String(item.text || ''),
      })),
  };
}

async function runLocked(task) {
  if (operation) {
    throw new Error('Зачекайте завершення поточної операції');
  }
  operation = task();
  try {
    return await operation;
  } finally {
    operation = null;
  }
}

function createWindow() {
  const window = new BrowserWindow({
    width: 1040,
    height: 680,
    minWidth: 880,
    minHeight: 600,
    frame: false,
    backgroundColor: '#0b0d10',
    autoHideMenuBar: true,
    show: false,
    title: 'Devices Tycoon',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  window.once('ready-to-show', () => window.show());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow = window;
}

const hasLock = app.requestSingleInstanceLock();
if (!hasLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(() => {
    ipcMain.handle('launcher:get-state', () => getState());
    ipcMain.handle('launcher:install', () => runLocked(installGame));
    ipcMain.handle('launcher:play', () => runLocked(playGame));
    ipcMain.on('window:minimize', () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize();
    });
    ipcMain.on('window:close', () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
    });

    createWindow();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}

const actionButton = document.getElementById('action');
const newsList = document.getElementById('news-list');
const newsCount = document.getElementById('news-count');
const statusDot = document.getElementById('status-dot');
const statusLabel = document.getElementById('status-label');
const versionPill = document.getElementById('version-pill');
const localPill = document.getElementById('local-pill');
const progressLabel = document.getElementById('progress-label');
const progressDetail = document.getElementById('progress-detail');
const progressFill = document.getElementById('progress-fill');
const message = document.getElementById('message');

const ACTION_TEXT = {
  install: 'Встановити',
  update: 'Оновити',
  play: 'Грати',
  retry: 'Повторити',
};

const STATUS_TEXT = {
  install: 'Гру не встановлено',
  update: 'Доступне оновлення',
  play: 'Готово до гри',
  retry: 'Немає зв’язку',
};

let currentAction = 'install';
let busy = false;

document.getElementById('minimize').addEventListener('click', () => {
  window.launcher.minimize();
});

document.getElementById('close').addEventListener('click', () => {
  window.launcher.close();
});

window.launcher.onProgress((payload) => {
  setProgress(payload);
});

actionButton.addEventListener('click', async () => {
  if (busy) return;
  clearMessage();
  if (currentAction === 'retry') {
    await refresh();
    return;
  }

  busy = true;
  actionButton.disabled = true;
  try {
    if (currentAction === 'play') {
      setProgress({ phase: 'verify', label: 'Перевірка SHA-256…', percent: null });
      await window.launcher.play();
    } else {
      await window.launcher.install();
      await refresh();
    }
  } catch (error) {
    showError(error && error.message ? error.message : 'Операція не вдалася');
    setProgress({
      phase: 'error',
      label: 'Операцію перервано',
      percent: 0,
    });
  } finally {
    busy = false;
    actionButton.disabled = currentAction === 'retry' ? false : busy;
    if (!busy) actionButton.disabled = false;
  }
});

function formatBytes(value) {
  const size = Number(value) || 0;
  if (size < 1024) return `${size} Б`;
  const units = ['КБ', 'МБ', 'ГБ'];
  let amount = size / 1024;
  let index = 0;
  while (amount >= 1024 && index < units.length - 1) {
    amount /= 1024;
    index += 1;
  }
  return `${amount.toFixed(amount >= 10 ? 0 : 1)} ${units[index]}`;
}

function setProgress(payload) {
  const percent = payload.percent;
  progressLabel.textContent = payload.label || '';
  progressFill.classList.toggle('indeterminate', percent == null);
  if (percent == null) {
    progressFill.style.width = '40%';
  } else {
    progressFill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
  }

  if (payload.total > 0) {
    progressDetail.textContent = `${formatBytes(payload.received)} / ${formatBytes(payload.total)}`;
  } else if (payload.received > 0) {
    progressDetail.textContent = formatBytes(payload.received);
  } else {
    progressDetail.textContent = percent == null ? '' : percent === 100 ? '100%' : '';
  }
}

function clearMessage() {
  message.textContent = '';
}

function showError(text) {
  message.textContent = text;
  statusDot.className = 'dot error';
}

function renderNews(news) {
  newsList.replaceChildren();
  const items = Array.isArray(news) ? news : [];
  newsCount.textContent = items.length ? String(items.length) : '';
  if (!items.length) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = 'Новин поки немає.';
    newsList.appendChild(empty);
    return;
  }

  for (const item of items) {
    const card = document.createElement('article');
    card.className = 'news-card';
    const time = document.createElement('time');
    time.textContent = item.date || '';
    const title = document.createElement('h3');
    title.textContent = item.title || 'Новина';
    const text = document.createElement('p');
    text.textContent = item.text || '';
    card.append(time, title, text);
    newsList.appendChild(card);
  }
}

function applyState(state) {
  currentAction = state.action;
  actionButton.textContent = ACTION_TEXT[state.action] || 'Встановити';
  actionButton.disabled = false;
  statusLabel.textContent = STATUS_TEXT[state.action] || '';
  statusDot.className = state.action === 'play' ? 'dot play' : state.action === 'retry' ? 'dot error' : 'dot';
  versionPill.textContent = state.remoteVersion ? `Сервер ${state.remoteVersion}` : 'Версія —';
  localPill.textContent = state.localVersion ? `Встановлено ${state.localVersion}` : 'Не встановлено';
  renderNews(state.news);
}

async function refresh() {
  actionButton.disabled = true;
  clearMessage();
  setProgress({ phase: 'check', label: 'Перевірка оновлень…', percent: null });
  try {
    const state = await window.launcher.getState();
    applyState(state);
    const idle =
      state.action === 'play'
        ? 'Можна запускати гру'
        : state.action === 'update'
          ? 'Потрібно оновити гру'
          : 'Готово до встановлення';
    setProgress({ phase: 'idle', label: idle, percent: state.action === 'play' ? 100 : 0 });
  } catch (error) {
    currentAction = 'retry';
    actionButton.textContent = ACTION_TEXT.retry;
    actionButton.disabled = false;
    statusLabel.textContent = STATUS_TEXT.retry;
    statusDot.className = 'dot error';
    versionPill.textContent = 'Версія —';
    renderNews([]);
    showError(error && error.message ? error.message : 'Не вдалося отримати version.json');
    setProgress({ phase: 'error', label: 'Не вдалося перевірити оновлення', percent: 0 });
  }
}

refresh();

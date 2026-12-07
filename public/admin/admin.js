'use strict';

/*
 * Admin console — free-answer game control.
 *
 * The admin console:
 *   - controls the game session;
 *   - configures rounds and question types;
 *   - monitors connected teams;
 *   - displays answers for every question in the selected round;
 *   - manually grades answers (+1);
 *   - displays cumulative scores;
 *   - controls presentation settings.
 */

const ADMIN_KEY = new URLSearchParams(location.search).get('k') || '';

const socket = ADMIN_KEY
  ? io({ auth: { token: ADMIN_KEY } })
  : io();

let sync = null;
let settings = null;
let freeRounds = [];

let freeRoundsDirty = false;
let freeRoundsInitialized = false;

let timerInterval = null;


/* -------------------------------------------------------------------------- */
/* HELPERS                                                                    */
/* -------------------------------------------------------------------------- */


function api(path, options = {}) {
  const opts = Object.assign({}, options);

  if (ADMIN_KEY) {
    opts.headers = Object.assign({}, opts.headers, {
      'x-admin-token': ADMIN_KEY
    });
  }

  return fetch(path, opts).then(async res => ({
    ok: res.ok,
    data: await res.json().catch(() => ({}))
  }));
}


/* -------------------------------------------------------------------------- */
/* SOCKET.IO                                                                  */
/* -------------------------------------------------------------------------- */

socket.on('connect', () => {
  socket.emit('admin:hello');
});


socket.on('adminDenied', d => {
  document.body.innerHTML =
    '<main style="padding:2rem;font-family:monospace;color:var(--c-text,#9effb8);line-height:1.6">' +
    '<h1 style="font-size:1.2rem">АДМИНКА ЗАБЛОКИРОВАНА</h1>' +
    '<p>' +
    esc(d && d.message ? d.message : 'НЕТ ДОСТУПА') +
    '</p>' +
    '<p>Откройте админку на компьютере, где запущен сервер, или задайте ' +
    'MARATHON_ADMIN_TOKEN set and load <code>/admin?k=&lt;token&gt;</code>.</p>' +
    '</main>';
});


socket.on('admin:sync', s => {
  sync = s;
  settings = s.settings || {};

  renderSession();
  renderFreeAnswerSetup();
  renderCurrentGame();
  renderRoundResults();
  renderSettings();
  updateAdminTimer();
});

// Handle question restart event (server broadcasts 'questionEnd' with restarted flag)
socket.on('questionEnd', data => {
  if (data && data.restarted) {
    // Force a fresh sync to update UI
    socket.emit('admin:hello');
  }
});


socket.on('connect_error', err => {
  console.error('[admin] socket connection failed:', err);
});


/* -------------------------------------------------------------------------- */
/* SESSION CONTROL                                                            */
/* -------------------------------------------------------------------------- */

const BADGE_COLORS = {
  QUESTION_ACTIVE: 'var(--c-amber)',
  REVEAL: 'var(--c-amber)',
  PODIUM: 'var(--c-magenta)',
  PAUSED: 'var(--c-amber)'
};


function renderSession() {
  if (!sync) return;

  const badge = $('state-badge');

  if (!badge) return;

  let stateText = String(sync.state || 'LOBBY')
    .replaceAll('_', ' ');

  if (sync.state === 'QUESTION_ACTIVE' && sync.freeAnswerPhase) {
    stateText += ' · ' + sync.freeAnswerPhase.toUpperCase();
  }

  badge.textContent = '● ' + stateText;

  const col =
    BADGE_COLORS[sync.state] ||
    'var(--c-green)';

  badge.style.borderColor = col;
  badge.style.color = col;

  $('pin').textContent = sync.pin || '····';

  if (sync.state === 'LOBBY') {
    $('progress').textContent = 'READY';
  } else {
    const qNum = Math.max(1, Number(sync.qNum || 0));
    const qTotal = Math.max(0, Number(sync.qTotal || 0));

    $('progress').textContent =
      qTotal ? `Q ${qNum}/${qTotal}` : 'READY';
  }

  renderOpButtons();
  renderPlayers();
}


/* -------------------------------------------------------------------------- */
/* OPERATOR BUTTONS                                                           */
/* -------------------------------------------------------------------------- */

function opControls(s) {
  if (!s) {
    return {
      buttons: [],
      hint: ''
    };
  }

  switch (s.state) {
    case 'LOBBY': {
      const rounds = s.freeAnswerGame?.rounds || [];
      const contentReady = rounds.length > 0;

      const canStart =
        s.connectedCount > 0 &&
        contentReady;

      return {
        buttons: [{
          label: '▸ НАЧАТЬ ИГРУ',
          event: 'host:start',
          primary: canStart,
          disabled: !canStart
        }],

        hint:
          `${rounds.length} ТУРЫ · СВОБОДНЫЙ ОТВЕТ` +
          (s.connectedCount
            ? ` · ${s.connectedCount} КОМАНД${s.connectedCount === 1 ? '' : 'Ы'}`
            : ' · ЖДЁМ КОМАНДЫ')
      };
    }

    case 'QUESTION_ACTIVE': {
      const buttons = [];

      if (s.freeAnswerPhase === 'paused') {
        buttons.push({
          label: '▶ ПРОДОЛЖИТЬ',
          event: 'host:freeAnswerResume',
          primary: true
        });
      } else if (s.freeAnswerPhase === 'active') {
        buttons.push({
          label: 'Ⅱ ПАУЗА',
          event: 'host:freeAnswerPause'
        });
      } else if (s.freeAnswerPhase === 'recording') {
        buttons.push({
          label: '● ЗАПИСЬ · ЖДИТЕ',
          disabled: true
        });
      }

      buttons.push({
        label: '≫ ПРОПУСТИТЬ ВОПРОС',
        event: 'host:skip'
      });

      buttons.push({
        label: '↻ ЗАНОВО',
        event: 'host:restartQuestion'
      });

      buttons.push({
        label: '× ЗАКОНЧИТЬ ИГРУ',
        event: 'host:end'
      });

      return {
        buttons,
        hint: freeAnswerPhaseHint(s)
      };
    }

    case 'REVEAL':
      return {
        buttons: [
          {
            label: s.qNum < s.qTotal
              ? '▸ СЛЕДУЮЩИЙ ВОПРОС'
              : '▸ ФИНАЛЬНЫЙ ПОДИУМ',
            event: 'host:next',
            primary: true
          },
          {
            label: '× ЗАКОНЧИТЬ ИГРУ',
            event: 'host:end'
          }
        ],
        hint:
          s.qNum < s.qTotal
            ? 'ПРОВЕРИТЬ ОТВЕТЫ · СЛЕДУЮЩИЙ ВОПРОС'
            : 'ПРОВЕРИТЬ ОТВЕТЫ · ФИНАЛЬНЫЙ ПОДИУМ'
      };

    case 'PODIUM':
      return {
        buttons: [{
          label: '↺ НОВАЯ ИГРА (ТА ЖЕ КОМНАТА)',
          event: 'host:newGame',
          primary: true
        }],
        hint: 'ОЧКИ СБРОШЕНЫ · НАСТРОЙКИ ИГРЫ СОХРАНЕНЫ'
      };

    default:
      return {
        buttons: [],
        hint: ''
      };
  }
}


function freeAnswerPhaseHint(s) {
  switch (s.freeAnswerPhase) {
    case 'active':
      return 'ОТВЕТЫ · ТАЙМЕР ИДЁТ';

    case 'paused':
      return 'ПАУЗА ОТ ОПЕРАТОРА';

    case 'recording':
      return 'ЗАПИСЬ ОТВЕТОВ · ПОСЛЕДНИЕ 10С';

    default:
      return '';
  }
}


function renderOpButtons() {
  const box = $('op-btns');

  if (!box) return;

  box.innerHTML = '';

  const { buttons, hint } = opControls(sync);

  for (const spec of buttons) {
    const button = document.createElement('button');

    button.className =
      'btn' +
      (spec.primary ? ' primary' : '');

    button.textContent = spec.label;
    button.disabled = !!spec.disabled;

    if (spec.event) {
      button.addEventListener('click', () => {
        socket.emit(spec.event);
      });
    }

    box.appendChild(button);
  }

  $('op-hint').textContent = hint;

  renderModePanel();
}


// The 3-button mode panel (ОБЫЧНЫЙ / БЛИЦ / ДУПЛЕТ) lets the operator pick
// how the next question runs. It is only visible in LOBBY and REVEAL — i.e.
// right next to the "start / next question" controls. Defaults to ОБЫЧНЫЙ
// and resets to it after a blitz/duplet (server does the reset).
function renderModePanel() {
  const panel = $('mode-panel');

  if (!panel) return;

  const visible =
    !!sync &&
    (sync.state === 'LOBBY' || sync.state === 'REVEAL');

  panel.hidden = !visible;

  if (!visible) return;

  const selected =
    sync.pendingType || 'normal';

  for (const button of panel.querySelectorAll('.mode-btn')) {
    button.classList.toggle(
      'on',
      button.dataset.mode === selected
    );
  }
}


function setupModePanel() {
  const panel = $('mode-panel');

  if (!panel) return;

  for (const button of panel.querySelectorAll('.mode-btn')) {
    button.addEventListener('click', () => {
      socket.emit('host:setMode', {
        type: button.dataset.mode
      });
    });
  }
}


/* -------------------------------------------------------------------------- */
/* PLAYERS / КОМАНДАS                                                            */
/* -------------------------------------------------------------------------- */

function playerDotClass(player) {
  if (!player.connected) {
    return 'offline';
  }

  // A connected player who still has internet access is flagged purple.
  if (player.hasNetwork) {
    return 'has-network';
  }

  if (player.answered) {
    return 'answered';
  }

  return 'online';
}

function isPlaceholder(player) {
  return player.isPlaceholder === true;
}


function formatPing(ts) {
  if (!ts || !Number.isFinite(ts)) return '—';
  const diff = Date.now() - ts;
  if (diff < 1000) return '<1с';
  if (diff < 60000) return Math.floor(diff / 1000) + 'с';
  if (diff < 3600000) return Math.floor(diff / 60000) + 'м';
  return Math.floor(diff / 3600000) + 'ч';
}

function renderPlayers() {
  const box = $('player-list');

  if (!box || !sync) return;

  box.innerHTML = '';

  const allTeams = sync.players || [];

  if (!allTeams.length) {
    box.innerHTML =
      '<div class="hint">НЕТ НАСТРОЕННЫХ КОМАНД</div>';

    return;
  }

  for (const player of allTeams) {
    const row = document.createElement('div');

    const isPH = isPlaceholder(player);
    row.className =
      'p-row' +
      (player.connected ? '' : ' offline') +
      (player.connected && player.hasNetwork
        ? ' has-network'
        : '') +
      (isPH ? ' placeholder' : '');

    const teamType = player.connected
      ? 'ТЕЛЕФОН'
      : (isPH ? 'НЕ ПОДКЛЮЧЕНА' : 'ОФФЛАЙН');

    const scoreDisplay = isPH ? '—' : fmt(player.score);
    const pingDisplay = player.connected && !isPH
      ? formatPing(player.lastPing)
      : '—';

    row.innerHTML = `
      <span class="p-dot ${playerDotClass(player)}"></span>
      <span class="p-name">${esc(player.nickname)}</span>
      <span class="p-type">${teamType}</span>
      <span class="p-score">${scoreDisplay}</span>
      <span class="p-ping">${pingDisplay}</span>
    `;

    // Only show kick button for connected, non-placeholder players
    if (player.connected && !isPH && player.token) {
      const kick = document.createElement('button');

      kick.className = 'p-kick';
      kick.textContent = 'ВЫГНАТЬ';

      kick.addEventListener('click', () => {
        socket.emit('host:kick', {
          token: player.token
        });
      });

      row.appendChild(kick);
    }

    box.appendChild(row);
  }
}


/* -------------------------------------------------------------------------- */
/* FREE-ANSWER GAME SETUP                                                     */
/* -------------------------------------------------------------------------- */

function copyRoundsFromServer() {
  const game = sync?.freeAnswerGame;

  if (!game || !Array.isArray(game.rounds)) {
    return;
  }

  freeRounds = game.rounds.map(round => ({
    number: round.number,
    count: (round.questions || []).length
  }));

  freeRoundsInitialized = true;
}


function renderFreeAnswerSetup() {
  if (!freeRoundsDirty || !freeRoundsInitialized) {
    copyRoundsFromServer();
  }

  renderFreeRounds();
}


function markFreeRoundsDirty() {
  freeRoundsDirty = true;
}


function renderFreeRounds() {
  const box = $('free-rounds');

  if (!box) return;

  box.innerHTML = '';

  if (!freeRounds.length) {
    box.innerHTML =
      '<div class="hint">НЕТ НАСТРОЕННЫХ ТУРОВ</div>';

    return;
  }

  freeRounds.forEach((round, roundIndex) => {
    const row = document.createElement('div');

    row.className = 'free-round';

    row.innerHTML = `
      <div class="free-round-head">
        <span>ТУР ${round.number}</span>
        <button class="btn xs danger-hover">УДАЛИТЬ</button>
      </div>

      <div class="free-count">
        <span>ВОПРОСЫ</span>
        <input type="number" min="1" max="99" value="${round.count}">
      </div>
    `;

    const input =
      row.querySelector('input');

    input.addEventListener('change', () => {
      const value = Math.max(
        1,
        Math.min(99, Number(input.value) || 1)
      );

      input.value = value;
      round.count = value;

      markFreeRoundsDirty();
    });

    row.querySelector('.free-round-head button')
      .addEventListener('click', () => {
        freeRounds.splice(roundIndex, 1);

        renumberRounds();
        markFreeRoundsDirty();

        renderFreeRounds();
      });

    box.appendChild(row);
  });
}


function renumberRound(round) {
  round.number = Number(round.number) || 1;
}


function renumberRounds() {
  freeRounds.forEach((round, index) => {
    round.number = index + 1;
  });
}


$('free-add-round').addEventListener('click', () => {
  freeRounds.push({
    number: freeRounds.length + 1,
    count: 1
  });

  markFreeRoundsDirty();
  renderFreeRounds();
});


$('free-save').addEventListener('click', () => {
  if (!freeRounds.length) {
    showFreeSaveMessage('ДОБАВЬТЕ ХОТЯ БЫ ОДИН ТУР', true);
    return;
  }

  if (freeRounds.some(round => !(round.count > 0))) {
    showFreeSaveMessage(
      'КАЖДЫЙ ТУР ДОЛЖЕН СОДЕРЖАТЬ ХОТЯ БЫ ОДИН ВОПРОС',
      true
    );

    return;
  }

  renumberRounds();

  socket.emit('host:configureFreeAnswer', {
    rounds: freeRounds
  });

  freeRoundsDirty = false;
  freeRoundsInitialized = true;

  showFreeSaveMessage('ИГРА СОХРАНЕНА');
});


$('free-clear').addEventListener('click', () => {
  socket.emit('host:clearFreeAnswer');

  freeRounds = [];
  freeRoundsDirty = false;
  freeRoundsInitialized = true;

  renderFreeRounds();

  showFreeSaveMessage('ИГРА ОЧИЩЕНА');
});


function showFreeSaveMessage(message, error = false) {
  const el = $('free-save-msg');

  el.textContent = message;
  el.classList.toggle('err', error);
  el.hidden = false;

  clearTimeout(showFreeSaveMessage.timer);

  showFreeSaveMessage.timer = setTimeout(() => {
    el.hidden = true;
  }, 3000);
}


/* -------------------------------------------------------------------------- */
/* CURRENT GAME                                                               */
/* -------------------------------------------------------------------------- */

function currentQuestion() {
  const index = Number(sync?.currentIndex ?? sync?.qNum - 1);

  if (!Number.isInteger(index) || index < 0) {
    return null;
  }

  const rounds = sync?.freeAnswerGame?.rounds || [];

  let offset = 0;

  for (const round of rounds) {
    const count = round.questions?.length || 0;

    if (index < offset + count) {
      return {
        round,
        question: round.questions[index - offset],
        index
      };
    }

    offset += count;
  }

  return null;
}


function renderCurrentGame() {
  if (!sync) return;

  const current = currentQuestion();

  if (!current) {
    $('current-round').textContent = '—';
    $('current-question').textContent = '—';
    $('current-type').textContent = '—';
    $('current-phase').textContent = 'ЖДЁМ ИГРУ';

    return;
  }

  $('current-round').textContent =
    current.round.number;

  $('current-question').textContent =
    current.question.number;

  // The type now comes from the live question, not the round config.
  const liveType =
    sync.currentQuestion?.type ||
    sync.pendingType ||
    'normal';

  $('current-type').textContent =
    String(liveType).toUpperCase();

  if (sync.state !== 'QUESTION_ACTIVE') {
    $('current-phase').textContent =
      String(sync.state || 'LOBBY').replaceAll('_', ' ');

    return;
  }

  $('current-phase').textContent =
    freeAnswerPhaseHint(sync);
}


/* -------------------------------------------------------------------------- */
/* ADMIN QUESTION TIMER                                                       */
/* -------------------------------------------------------------------------- */

function timerRemainingMs() {
  if (!sync || sync.state !== 'QUESTION_ACTIVE') {
    return null;
  }

  if (sync.freeAnswerPhase === 'paused') {
    const pausedRemaining = Number(sync.freeAnswerRemainingMs);

    return Number.isFinite(pausedRemaining)
      ? Math.max(0, pausedRemaining)
      : null;
  }

  const phase = sync.freeAnswerPhase;

  if (phase !== 'active' && phase !== 'recording') {
    return null;
  }

  const phaseStart = Number(sync.freeAnswerPhaseStart);
  const phaseLimit = Number(sync.freeAnswerPhaseLimit);

  if (
    Number.isFinite(phaseStart) &&
    Number.isFinite(phaseLimit) &&
    phaseLimit > 0
  ) {
    const elapsed = Date.now() - phaseStart;

    return Math.max(0, phaseLimit * 1000 - elapsed);
  }

  const remaining = Number(sync.freeAnswerRemainingMs);

  return Number.isFinite(remaining)
    ? Math.max(0, remaining)
    : null;
}


function formatTimer(ms) {
  if (ms === null || !Number.isFinite(ms)) {
    return '—';
  }

  const seconds = Math.ceil(ms / 1000);

  return String(seconds).padStart(2, '0');
}


function updateAdminTimer() {
  const timer = $('admin-timer');
  const fill = $('admin-timer-fill');

  if (!timer || !fill) return;

  const active =
    sync?.state === 'QUESTION_ACTIVE';

  const phase = sync?.freeAnswerPhase;

  if (!active || !phase) {
    timer.textContent = '—';
    timer.classList.remove('low');
    fill.classList.remove('low');
    fill.style.width = '0%';
    return;
  }

  const remaining = timerRemainingMs();

  if (remaining === null) {
    timer.textContent = '—';
    return;
  }

  timer.textContent = formatTimer(remaining);

  const isLow =
    phase === 'recording' ||
    remaining <= 10000;

  timer.classList.toggle('low', isLow);
  fill.classList.toggle('low', isLow);

  const limit = Number(sync.freeAnswerPhaseLimit);

  if (Number.isFinite(limit) && limit > 0) {
    const percent = Math.max(
      0,
      Math.min(100, remaining / (limit * 1000) * 100)
    );

    fill.style.width = `${percent}%`;
  } else {
    fill.style.width = '0%';
  }
}


if (timerInterval) {
  clearInterval(timerInterval);
}

timerInterval = setInterval(updateAdminTimer, 100);


/* -------------------------------------------------------------------------- */
/* ТУР RESULTS                                                              */
/* -------------------------------------------------------------------------- */

/*
 * The server snapshot contains answers for all questions.
 *
 * The renderer accepts either:
 *   - an array of question result objects;
 *   - an object keyed by question index.
 *
 * Each question result should contain:
 *   questionIndex, roundNumber, questionNumber, answers / teams.
 *
 * Each answer should contain:
 *   token, nickname, answer, correct.
 */

function getRoundResultsData() {
  const data = sync?.freeAnswerAnswers;

  if (Array.isArray(data)) {
    return data;
  }

  if (data && typeof data === 'object') {
    return Object.entries(data).map(([index, value]) => {
      if (Array.isArray(value)) {
        return {
          questionIndex: Number(index),
          answers: value
        };
      }

      return Object.assign(
        { questionIndex: Number(index) },
        value
      );
    });
  }

  return [];
}


function flattenQuestions() {
  const rounds = sync?.freeAnswerGame?.rounds || [];

  const result = [];
  let globalIndex = 0;

  for (const round of rounds) {
    for (const question of round.questions || []) {
      // Question types are no longer stored per-question. The only typed
      // question is the live one, so show its type in the results table too.
      const isLive =
        Number(globalIndex) === Number(sync?.currentIndex);

      const type =
        isLive && sync?.currentQuestion?.type
          ? sync.currentQuestion.type
          : 'normal';

      result.push({
        index: globalIndex,
        roundNumber: round.number,
        questionNumber: question.number,
        type
      });

      globalIndex++;
    }
  }

  return result;
}


function getSelectedRoundNumber() {
  const select = $('results-round');

  if (!select) return null;

  const value = Number(select.value);

  return Number.isFinite(value)
    ? value
    : null;
}


function populateResultsRoundSelect() {
  const select = $('results-round');

  if (!select || !sync) return;

  const previous = select.value;
  const rounds = sync.freeAnswerGame?.rounds || [];

  select.innerHTML = '';

  if (!rounds.length) {
    const option = document.createElement('option');

    option.value = '';
    option.textContent = 'НЕТ ТУРОВ';

    select.appendChild(option);
    select.disabled = true;

    return;
  }

  select.disabled = false;

  rounds.forEach(round => {
    const option = document.createElement('option');

    option.value = String(round.number);
    option.textContent = `ТУР ${round.number}`;

    select.appendChild(option);
  });

  const stillExists = rounds.some(
    round => String(round.number) === previous
  );

  if (stillExists) {
    select.value = previous;
  } else {
    const current = currentQuestion();

    select.value = String(
      current?.round.number ?? rounds[0].number
    );
  }
}


function normalizeQuestionAnswers(questionResult) {
  if (Array.isArray(questionResult.answers)) {
    return questionResult.answers;
  }

  if (Array.isArray(questionResult.teams)) {
    return questionResult.teams;
  }

  if (Array.isArray(questionResult.results)) {
    return questionResult.results;
  }

  return [];
}


function findQuestionResult(questionIndex, results) {
  return results.find(item => {
    return Number(item.questionIndex) === Number(questionIndex);
  });
}


function answerForToken(questionResult, token) {
  if (!questionResult) return null;

  const answers = normalizeQuestionAnswers(questionResult);

  return answers.find(item => item.token === token) || null;
}


function renderRoundResults() {
  if (!sync) return;

  const head = $('round-results-head');
  const body = $('round-results-body');

  if (!head || !body) return;

  populateResultsRoundSelect();

  const roundNumber = getSelectedRoundNumber();

  const rounds = sync.freeAnswerGame?.rounds || [];

  const round = rounds.find(
    item => Number(item.number) === roundNumber
  );

  if (!round) {
    head.innerHTML = '';
    body.innerHTML =
      '<tr><td class="empty-cell">ТУР НЕ ВЫБРАН</td></tr>';

    return;
  }

  const questions = flattenQuestions()
    .filter(question => {
      return Number(question.roundNumber) === roundNumber;
    });

  // Use all configured teams (including placeholders for unconnected teams)
  const allTeams = Array.isArray(sync.players)
    ? [...sync.players]
    : [];

  const results = getRoundResultsData();

  head.innerHTML = '';

  const headerRow = document.createElement('tr');

  const teamHeader = document.createElement('th');
  teamHeader.textContent = 'КОМАНДА';
  headerRow.appendChild(teamHeader);

  questions.forEach(question => {
    const th = document.createElement('th');

    th.textContent =
      `Q${question.questionNumber} · ${String(question.type || 'normal').toUpperCase()}`;

    headerRow.appendChild(th);
  });

  head.appendChild(headerRow);

  body.innerHTML = '';

  if (!allTeams.length) {
    body.innerHTML =
      `<tr><td colspan="${questions.length + 1}" class="empty-cell">НЕТ КОМАНД</td></tr>`;

    return;
  }

  if (!questions.length) {
    body.innerHTML =
      '<tr><td class="empty-cell">НЕТ ВОПРОСОВ В ЭТОМ ТУРЕ</td></tr>';

    return;
  }

  // Sort: connected teams first (by score desc), then placeholders alphabetically
  allTeams.sort((a, b) => {
    const aPh = isPlaceholder(a);
    const bPh = isPlaceholder(b);

    if (aPh && !bPh) return 1;
    if (!aPh && bPh) return -1;
    if (!aPh && !bPh) {
      return (b.score || 0) - (a.score || 0);
    }
    return String(a.nickname).localeCompare(String(b.nickname));
  });

  for (const player of allTeams) {
    const row = document.createElement('tr');

    if (!player.connected) {
      row.classList.add('offline');
    }
    if (isPlaceholder(player)) {
      row.classList.add('placeholder');
    }

    const teamCell = document.createElement('td');

    teamCell.className = 'team-cell';
    teamCell.textContent = player.nickname;

    row.appendChild(teamCell);

    for (const question of questions) {
      const td = document.createElement('td');

      // For placeholder teams, there's no token, so no answer can exist
      let answerResult = null;
      if (!isPlaceholder(player) && player.token) {
        const questionResult = findQuestionResult(
          question.index,
          results
        );
        answerResult = answerForToken(questionResult, player.token);
      }

      const answer = answerResult?.answer ?? '';
      const correct = !!answerResult?.correct;

      td.className = 'round-answer-cell';

      if (correct) {
        td.classList.add('correct');
      }

      if (!answerResult || !String(answer).trim()) {
        td.classList.add('empty');
        td.textContent = isPlaceholder(player) ? '—' : '—';
      } else {
        td.textContent = String(answer);
        td.title = correct
          ? 'ПРАВИЛЬНО · НАЖМИТЕ, ЧТОБЫ УБРАТЬ +1'
          : 'НАЖМИТЕ, ЧТОБЫ НАЧИСЛИТЬ +1';
      }

      if (answerResult && !isPlaceholder(player) && player.token) {
        td.addEventListener('click', () => {
          socket.emit('host:gradeFreeAnswer', {
            questionIndex: question.index,
            token: player.token
          });
        });
      }

      row.appendChild(td);
    }

    body.appendChild(row);
  }
}


$('results-round')?.addEventListener('change', () => {
  renderRoundResults();
});


/* -------------------------------------------------------------------------- */
/* PRESENTATION SETTINGS                                                      */
/* -------------------------------------------------------------------------- */

const ACCENT_PRESETS = [
  '#56ff8a',
  '#55e6ff',
  '#ffb347',
  '#ff6ad5',
  '#ff6a6a',
  '#b98cff',
  '#ffffff'
];


function renderPresentation() {
  if (!settings) return;

  const bankName =
    settings.bankName || 'МАРАФОН ПО КВРМ';

  const accent =
    (settings.accent || ACCENT_DEFAULT)
      .toLowerCase();

  $('bank-name-preview').textContent =
    bankName.toUpperCase();

  if (document.activeElement !== $('set-bankname')) {
    $('set-bankname').value =
      settings.bankName || '';
  }

  if (document.activeElement !== $('set-accent')) {
    $('set-accent').value = accent;
  }

  $('accent-hex').textContent = accent;

  $('accent-reset').disabled =
    accent === ACCENT_DEFAULT;

  for (const swatch of $('accent-swatches').children) {
    swatch.classList.toggle(
      'on',
      swatch.dataset.hex === accent
    );
  }

  applyAccent(accent);
}


function renderSettings() {
  renderPresentation();

  const group = $('network-protection-group');
  const hint = $('np-hint');
  if (group && settings) {
    const enabled = !!settings.networkProtection;
    group.querySelectorAll('.np-btn').forEach(btn => {
      const val = btn.dataset.value === 'true';
      btn.classList.toggle('active', val === enabled);
      btn.disabled = val === enabled;
    });
    if (hint) {
      hint.textContent = enabled
        ? 'ВКЛЮЧЕНО: игроки с интернетом не могут сдавать ответы'
        : 'ВЫКЛЮЧЕНО: игроки могут пользоваться интернетом';
    }
  }
}


function buildAccentSwatches() {
  const box = $('accent-swatches');

  if (!box) return;

  box.innerHTML = '';

  for (const hex of ACCENT_PRESETS) {
    const button = document.createElement('button');

    button.className = 'swatch';
    button.dataset.hex = hex;
    button.style.background = hex;
    button.title = hex;

    button.addEventListener('click', () => {
      setAccent(hex);
    });

    box.appendChild(button);
  }
}


buildAccentSwatches();


function setAccent(hex) {
  hex = String(hex).toLowerCase();

  applyAccent(hex);

  $('accent-hex').textContent = hex;

  putSettings({
    accent: hex
  });
}


$('set-accent').addEventListener('input', event => {
  const hex =
    event.target.value.toLowerCase();

  $('accent-hex').textContent = hex;

  applyAccent(hex);
});


$('set-accent').addEventListener('change', event => {
  setAccent(event.target.value);
});


$('accent-reset').addEventListener('click', () => {
  setAccent(ACCENT_DEFAULT);
});


$('set-bankname').addEventListener('input', event => {
  const value =
    event.target.value.trim() ||
    'МАРАФОН ПО КВРМ';

  $('bank-name-preview').textContent =
    value.toUpperCase();
});


$('set-bankname').addEventListener('change', event => {
  putSettings({
    bankName: event.target.value
  });
});


setupModePanel();


// Network protection button group
const npGroup = $('network-protection-group');
if (npGroup) {
  npGroup.addEventListener('click', e => {
    const btn = e.target.closest('.np-btn');
    if (!btn || btn.disabled) return;
    const value = btn.dataset.value === 'true';
    putSettings({ networkProtection: value });
  });
}

async function putSettings(patch) {
  const { ok, data } =
    await api('/api/settings', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(patch)
    });

  if (!ok) {
    console.error(
      '[admin] settings update failed:',
      data
    );

    return;
  }

  settings = data;

  renderSettings();
}
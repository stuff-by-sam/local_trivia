'use strict';

/*
 * Results page — public view of the round results table.
 *
 * This is a read-only copy of the admin panel's round results table.
 * It connects to Socket.IO and displays the same data without admin controls.
 */

const RESULTS_KEY = new URLSearchParams(location.search).get('k') || '';

const socket = RESULTS_KEY
  ? io({ auth: { token: RESULTS_KEY } })
  : io();

let sync = null;
let settings = null;

/* -------------------------------------------------------------------------- */
/* HELPERS                                                                    */
/* -------------------------------------------------------------------------- */

function api(path, options = {}) {
  const opts = Object.assign({}, options);

  if (RESULTS_KEY) {
    opts.headers = Object.assign({}, opts.headers, {
      'x-admin-token': RESULTS_KEY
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
    '<h1 style="font-size:1.2rem">РЕЗУЛЬТАТЫ НЕДОСТУПНЫ</h1>' +
    '<p>' +
    esc(d && d.message ? d.message : 'НЕТ ДОСТУПА') +
    '</p>' +
    '<p>Откройте результаты на компьютере, где запущен сервер, или задайте ' +
    'MARATHON_ADMIN_TOKEN и добавьте ?k=<token> для просмотра с этого устройства.</p>' +
    '</main>';
});


socket.on('admin:sync', s => {
  sync = s;
  settings = s.settings || {};
  renderResults();
});

socket.on('connect_error', err => {
  console.error('[results] socket connection failed:', err);
});

/* -------------------------------------------------------------------------- */
/* RENDERING                                                                  */
/* -------------------------------------------------------------------------- */

const BADGE_COLORS = {
  QUESTION_ACTIVE: 'var(--c-amber)',
  REVEAL: 'var(--c-amber)',
  PODIUM: 'var(--c-magenta)',
  PAUSED: 'var(--c-amber)'
};

function isPlaceholder(player) {
  return player.isPlaceholder === true;
}

function renderResults() {
  if (!sync) return;

  const badge = $('results-state');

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

  if (sync.state === 'LOBBY') {
    $('results-progress').textContent = 'READY';
  } else {
    const qNum = Math.max(1, Number(sync.qNum || 0));
    const qTotal = Math.max(0, Number(sync.qTotal || 0));

    $('results-progress').textContent =
      qTotal ? `Q ${qNum}/${qTotal}` : 'READY';
  }

  renderRoundResults();
}

/* -------------------------------------------------------------------------- */
/* ROUND RESULTS                                                              */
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
  // Use freeAnswerGame rounds if configured, otherwise fall back to config rounds
  const freeRounds = sync?.freeAnswerGame?.rounds || [];
  const configRounds = (sync?.rounds || []).map((count, i) => ({
    number: i + 1,
    questions: Array.from({ length: count }, (_, q) => ({ number: q + 1 }))
  }));
  const rounds = freeRounds.length ? freeRounds : configRounds;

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
  // Use freeAnswerGame rounds if configured, otherwise fall back to config rounds
  const freeRounds = sync.freeAnswerGame?.rounds || [];
  const configRounds = (sync.rounds || []).map((count, i) => ({
    number: i + 1,
    count
  }));
  const rounds = freeRounds.length ? freeRounds : configRounds;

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
    select.value = String(rounds[0].number);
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

  // Use freeAnswerGame rounds if configured, otherwise fall back to config rounds
  const freeRounds = sync.freeAnswerGame?.rounds || [];
  const configRounds = (sync.rounds || []).map((count, i) => ({
    number: i + 1,
    count
  }));
  const rounds = freeRounds.length ? freeRounds : configRounds;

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
      `Q${question.questionNumber}`;

    headerRow.appendChild(th);
  });

  // Add total column header
  const totalTh = document.createElement('th');
  totalTh.textContent = 'ИТОГО';
  headerRow.appendChild(totalTh);

  head.appendChild(headerRow);

  body.innerHTML = '';

  if (!allTeams.length) {
    body.innerHTML =
      `<tr><td colspan="${questions.length + 2}" class="empty-cell">НЕТ КОМАНД</td></tr>`;

    return;
  }

  if (!questions.length) {
    body.innerHTML =
      '<tr><td class="empty-cell">НЕТ ВОПРОСОВ В ЭТОМ ТУРЕ</td></tr>';

    return;
  }

  // Teams are already in config-file order (server sends sync.players in order);
  // do not re-sort — the user wants the config order preserved.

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

    // Calculate total correct answers for this player
    let totalCorrect = 0;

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

      const correct = !!answerResult?.correct;

      td.className = 'round-answer-cell';

      // Show 1 if correct, 0 if not
      if (correct) {
        td.textContent = '1';
        td.classList.add('correct');
        totalCorrect++;
      } else {
        td.textContent = '0';
        td.classList.add('empty');
      }

      // No click handler for grading — this is read-only

      row.appendChild(td);
    }

    // Add total cell
    const totalTd = document.createElement('td');
    totalTd.textContent = String(totalCorrect);
    totalTd.className = 'round-answer-cell';
    // Highlight total if any correct answers
    if (totalCorrect > 0) {
      totalTd.classList.add('correct');
    } else {
      totalTd.classList.add('empty');
    }

    row.appendChild(totalTd);

    body.appendChild(row);
  }
}


$('results-round')?.addEventListener('change', () => {
  renderRoundResults();
});
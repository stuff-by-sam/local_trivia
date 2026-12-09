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
  socket.emit('results:hello');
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


socket.on('results:sync', s => {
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
  QUESTION_ACTIVE: 'var(--c-green)',
  REVEAL: 'var(--c-green)',
  PODIUM: 'var(--c-magenta)',
  PAUSED: 'var(--c-green)'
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

  renderSummaryTable();
  renderRoundResults();
}

function renderSummaryTable() {
  if (!sync) return;

  const head = $('summary-head');
  const body = $('summary-body');

  if (!head || !body) return;

  // Use freeAnswerGame rounds if configured, otherwise fall back to config rounds
  const freeRounds = sync.freeAnswerGame?.rounds || [];
  const configRounds = (sync.rounds || []).map((count, i) => ({
    number: i + 1,
    count
  }));
  const rounds = freeRounds.length ? freeRounds : configRounds;

  if (!rounds.length) {
    head.innerHTML = '<tr><th>КОМАНДА</th><th>Σ</th></tr>';
    body.innerHTML = '<tr><td class="empty-cell">НЕТ ТУРОВ</td><td class="empty-cell">—</td></tr>';
    return;
  }

  // Get all questions grouped by round
  const allQuestions = flattenQuestions();
  const questionsByRound = new Map();
  for (const round of rounds) {
    questionsByRound.set(round.number, allQuestions.filter(q => Number(q.roundNumber) === round.number));
  }

  // Use all configured teams (including placeholders for unconnected teams)
  const allTeams = Array.isArray(sync.players)
    ? [...sync.players]
    : [];

  const results = getRoundResultsData();

  // Build header: КОМАНДА | Σ | T1 | T2 | ...
  head.innerHTML = '';
  const headerRow = document.createElement('tr');

  const teamHeader = document.createElement('th');
  teamHeader.textContent = 'КОМАНДА';
  teamHeader.classList.add('team-header');
  headerRow.appendChild(teamHeader);

  // Σ header (grand total)
  const sigmaHeader = document.createElement('th');
  sigmaHeader.textContent = 'Σ';
  sigmaHeader.classList.add('sigma-header');
  headerRow.appendChild(sigmaHeader);

  // Round total headers (T1, T2, ...)
  for (const round of rounds) {
    const roundHeader = document.createElement('th');
    roundHeader.textContent = `T${round.number}`;
    roundHeader.classList.add('round-total-header');
    headerRow.appendChild(roundHeader);
  }

  head.appendChild(headerRow);

  body.innerHTML = '';

  if (!allTeams.length) {
    const colSpan = 2 + rounds.length;
    body.innerHTML = `<tr><td colspan="${colSpan}" class="empty-cell">НЕТ КОМАНД</td></tr>`;
    return;
  }

  // Check if any round has questions
  let hasAnyQuestions = false;
  for (const round of rounds) {
    const questions = questionsByRound.get(round.number) || [];
    if (questions.length > 0) {
      hasAnyQuestions = true;
      break;
    }
  }

  if (!hasAnyQuestions) {
    const colSpan = 2 + rounds.length;
    body.innerHTML = `<tr><td colspan="${colSpan}" class="empty-cell">НЕТ ВОПРОСОВ В ТУРАХ</td></tr>`;
    return;
  }

  // Calculate sorting keys for each team: grand total, then per-round totals backward
  const teamsWithScores = allTeams.map(player => {
    let grandTotal = 0;
    const roundTotals = [];

    for (const round of rounds) {
      const questions = questionsByRound.get(round.number) || [];
      let roundTotalCorrect = 0;

      for (const question of questions) {
        let answerResult = null;
        if (!isPlaceholder(player) && player.token) {
          const questionResult = findQuestionResult(question.index, results);
          answerResult = answerForToken(questionResult, player.token);
        }
        if (!!answerResult?.correct) {
          roundTotalCorrect++;
        }
      }

      roundTotals.push(roundTotalCorrect);
      grandTotal += roundTotalCorrect;
    }

    return { player, grandTotal, roundTotals };
  });

  // Sort by: grand total descending, then per-round totals backward (last round first, then previous, etc.)
  teamsWithScores.sort((a, b) => {
    // First by grand total
    if (b.grandTotal !== a.grandTotal) {
      return b.grandTotal - a.grandTotal;
    }
    // Then by rounds in reverse order (last round first, then second-to-last, etc.)
    for (let i = rounds.length - 1; i >= 0; i--) {
      if (b.roundTotals[i] !== a.roundTotals[i]) {
        return b.roundTotals[i] - a.roundTotals[i];
      }
    }
    return 0;
  });

  // Render sorted teams
  for (const { player, grandTotal, roundTotals } of teamsWithScores) {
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

    // Insert Σ (grand total) cell as second cell
    const sigmaTd = document.createElement('td');
    sigmaTd.textContent = String(grandTotal);
    sigmaTd.className = 'summary-cell sigma-cell';
    if (grandTotal > 0) {
      sigmaTd.classList.add('correct');
    } else {
      sigmaTd.classList.add('empty');
    }
    row.appendChild(sigmaTd);

    // Insert round total cells
    for (let i = 0; i < roundTotals.length; i++) {
      const roundTotal = roundTotals[i];
      const td = document.createElement('td');
      td.textContent = String(roundTotal);
      td.className = 'summary-cell round-total-cell';
      if (roundTotal > 0) {
        td.classList.add('correct');
      } else {
        td.classList.add('empty');
      }
      row.appendChild(td);
    }

    body.appendChild(row);
  }
}

/* Tab switching logic */
document.addEventListener('DOMContentLoaded', () => {
  const tabButtons = document.querySelectorAll('.results-tab-btn');
  const tabContents = document.querySelectorAll('.results-tab-content');

  tabButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;

      tabButtons.forEach(b => b.classList.remove('active'));
      btn.classList.add('active');

      tabContents.forEach(c => c.classList.remove('active'));
      document.getElementById(tab + '-tab')?.classList.add('active');
    });
  });
});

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
  const data = sync?.answers;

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

  // Use freeAnswerGame rounds if configured, otherwise fall back to config rounds
  const freeRounds = sync.freeAnswerGame?.rounds || [];
  const configRounds = (sync.rounds || []).map((count, i) => ({
    number: i + 1,
    count
  }));
  const rounds = freeRounds.length ? freeRounds : configRounds;

  if (!rounds.length) {
    head.innerHTML = '<tr><th>КОМАНДА</th><th>Σ</th></tr>';
    body.innerHTML = '<tr><td class="empty-cell">НЕТ ТУРОВ</td><td class="empty-cell">—</td></tr>';
    return;
  }

  // Get all questions grouped by round
  const allQuestions = flattenQuestions();
  const questionsByRound = new Map();
  for (const round of rounds) {
    questionsByRound.set(round.number, allQuestions.filter(q => Number(q.roundNumber) === round.number));
  }

  // Use all configured teams (including placeholders for unconnected teams)
  const allTeams = Array.isArray(sync.players)
    ? [...sync.players]
    : [];

  const results = getRoundResultsData();

  // Calculate total data columns (excluding team column and Σ column)
  let totalDataCols = 0;
  for (const round of rounds) {
    const questions = questionsByRound.get(round.number) || [];
    totalDataCols += questions.length + 1; // questions + total
  }

  // Build TWO header rows:
  // Row 1: "КОМАНДА" + "Σ" + round labels (each spanning its questions + total)
  // Row 2: empty corner + empty corner + question headers + total headers for each round
  head.innerHTML = '';

  // Row 1: Round labels
  const headerRow1 = document.createElement('tr');

  const teamHeader1 = document.createElement('th');
  teamHeader1.textContent = 'КОМАНДА';
  teamHeader1.classList.add('team-header');
  teamHeader1.rowSpan = 2; // spans both header rows
  headerRow1.appendChild(teamHeader1);

  // Σ header (grand total) - also spans both rows
  const sigmaHeader1 = document.createElement('th');
  sigmaHeader1.textContent = 'Σ';
  sigmaHeader1.classList.add('sigma-header');
  sigmaHeader1.rowSpan = 2;
  headerRow1.appendChild(sigmaHeader1);

  for (const round of rounds) {
    const questions = questionsByRound.get(round.number) || [];
    const span = questions.length + 1; // questions + total

    const roundLabelTh = document.createElement('th');
    roundLabelTh.textContent = `ТУР ${round.number}`;
    roundLabelTh.classList.add('round-label-header');
    roundLabelTh.colSpan = span;
    headerRow1.appendChild(roundLabelTh);
  }

  head.appendChild(headerRow1);

  // Row 2: Question headers + total headers
  const headerRow2 = document.createElement('tr');

  for (const round of rounds) {
    const questions = questionsByRound.get(round.number) || [];

    for (const question of questions) {
      const th = document.createElement('th');
      th.textContent = `Q${question.questionNumber}`;
      th.classList.add('question-header');
      headerRow2.appendChild(th);
    }

    // Total header
    const totalTh = document.createElement('th');
    totalTh.textContent = 'ИТОГО';
    totalTh.classList.add('total-header');
    headerRow2.appendChild(totalTh);
  }

  head.appendChild(headerRow2);

  body.innerHTML = '';

  if (!allTeams.length) {
    body.innerHTML = `<tr><td colspan="${2 + totalDataCols}" class="empty-cell">НЕТ КОМАНД</td></tr>`;
    return;
  }

  // Check if any round has questions
  let hasAnyQuestions = false;
  for (const round of rounds) {
    const questions = questionsByRound.get(round.number) || [];
    if (questions.length > 0) {
      hasAnyQuestions = true;
      break;
    }
  }

  if (!hasAnyQuestions) {
    body.innerHTML = `<tr><td colspan="${2 + totalDataCols}" class="empty-cell">НЕТ ВОПРОСОВ В ТУРАХ</td></tr>`;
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

    // Calculate grand total across all rounds for this player
    let grandTotal = 0;

    // For each round, render questions + total, and accumulate grand total
    for (const round of rounds) {
      const questions = questionsByRound.get(round.number) || [];
      let roundTotalCorrect = 0;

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
          roundTotalCorrect++;
        } else {
          td.textContent = '0';
          td.classList.add('empty');
        }

        // No click handler for grading — this is read-only

        row.appendChild(td);
      }

      // Add total cell for this round
      const totalTd = document.createElement('td');
      totalTd.textContent = String(roundTotalCorrect);
      totalTd.className = 'round-answer-cell total-cell';
      // Highlight total if any correct answers
      if (roundTotalCorrect > 0) {
        totalTd.classList.add('correct');
      } else {
        totalTd.classList.add('empty');
      }

      row.appendChild(totalTd);

      grandTotal += roundTotalCorrect;
    }

    // Insert Σ (grand total) cell as the second cell (after team name)
    // We need to insert it at position 1 (after team cell)
    const sigmaTd = document.createElement('td');
    sigmaTd.textContent = String(grandTotal);
    sigmaTd.className = 'round-answer-cell sigma-cell';
    if (grandTotal > 0) {
      sigmaTd.classList.add('correct');
    } else {
      sigmaTd.classList.add('empty');
    }

    // Insert after team cell (index 1)
    row.insertBefore(sigmaTd, row.children[1]);

    body.appendChild(row);
  }
}


$('results-round')?.addEventListener('change', () => {
  renderRoundResults();
});
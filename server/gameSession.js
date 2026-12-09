'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { rankPlayers } = require('./scoring');

const FREE_ANSWER_RECORDING_SECONDS = 10;
const FREE_ANSWER_RECORDING_GRACE_SECONDS = 3;

const FREE_ANSWER_RECORDING_TOTAL_MS =
  (FREE_ANSWER_RECORDING_SECONDS +
    FREE_ANSWER_RECORDING_GRACE_SECONDS) * 1000;

// In-memory session state machine.
// LOBBY → QUESTION_ACTIVE → REVEAL → … → PODIUM → LOBBY
//
// The session never talks to Socket.IO directly: index.js injects a `bus`.

class GameSession {
  constructor({ repo, bus, enableFreeAnswer = false }) {
    this.repo = repo;
    this.bus = bus;
    this.enableFreeAnswer = enableFreeAnswer;

    // Load teams from config file
    this.teams = this.loadTeams();

    // Build PIN to team name lookup
    this.pinToTeam = new Map();
    for (const team of this.teams) {
      this.pinToTeam.set(String(team.pin), team.name);
    }

    // Keep a PIN for display purposes (first team's PIN)
    this.pin = this.teams.length > 0 ? String(this.teams[0].pin) : String(
      1000 + Math.floor(Math.random() * 9000)
    );

    this.players = new Map();

    this.resetGame();

    this.tickTimer = setInterval(
      () => this.tick(),
      100
    );

    this.tickTimer.unref?.();
  }

  loadConfig() {
    const configPath = path.join(__dirname, '..', 'game_config.json');

    if (!fs.existsSync(configPath)) {
      console.warn('game_config.json not found, using fallback');
      return { teams: [], rounds: [], presenter: {} };
    }

    try {
      const content = fs.readFileSync(configPath, 'utf8');
      const config = JSON.parse(content);
      return {
        teams: config.teams || [],
        rounds: Array.isArray(config.rounds) ? config.rounds : [],
        presenter: config.presenter || {}
      };
    } catch (err) {
      console.error('Failed to load game_config.json:', err);
      return { teams: [], rounds: [], presenter: {} };
    }
  }

  loadTeams() {
    return this.loadConfig().teams;
  }

  loadRounds() {
    return this.loadConfig().rounds;
  }

  loadPresenterConfig() {
    return this.loadConfig().presenter || {};
  }

  resetGame() {
    this.state = 'LOBBY';

    this.order = [];
    this.idx = -1;
    this.current = null;

    // Type (normal / blitz / duplet) for the NEXT question. The operator
    // picks it from the 3-button panel before launching a question; it is
    // copied into `current.type` by nextQuestion() and reset to 'normal'
    // after a blitz or duplet.
    this.pendingType = 'normal';

    this.qStart = 0;
    this.qLimit = 60;

    // Auto-initialize freeAnswerGame from config if free-answer mode is enabled
    // and no manual configuration exists yet. This allows the game to start
    // immediately with rounds from game_config.json without requiring the
    // operator to click "Save" in the admin panel.
    if (this.enableFreeAnswer && !this.freeAnswerGame) {
      this.freeAnswerGame = this.buildFreeAnswerGameFromConfig();
    }

    this.freeAnswerPhase = null;
    this.freeAnswerPhaseStart = 0;
    this.freeAnswerPhaseLimit = 0;
    this.freeAnswerSubQuestion = 0;

    // Additional pause information:
    //
    // manual:
    //   Resume the same subquestion with its remaining time.
    //
    // between-subquestions:
    //   Resume the next subquestion with its full time limit.
    this.freeAnswerPauseReason = null;
    this.freeAnswerRemainingMs = null;

    // questionIndex -> Map<playerToken, result>
    //
    // result:
    // {
    //   answer: string,
    //   correct: boolean
    // }
    this.freeAnswerResults = new Map();

    // When true, we entered REVEAL via skip() or restartCurrentQuestion(),
    // and next() should start the CURRENT question (not advance to next).
    // Reset to false when entering REVEAL via normal flow (endRound).
    this.revealFromSkipOrRestart = false;

    this.clearAuto();
  }

  // Build free-answer game configuration from game_config.json rounds.
  // Config format: rounds: [11, 5, 6] (question counts per round)
  // Returns: { rounds: [{ number: 1, questions: [{ number: 1 }, ...] }, ...] }
  buildFreeAnswerGameFromConfig() {
    const rounds = this.loadRounds();

    if (!Array.isArray(rounds) || !rounds.length) {
      return null;
    }

    const normalized = rounds.map((count, roundIndex) => {
      const questionCount = Number.isInteger(count) && count > 0 ? count : 1;
      const questions = Array.from(
        { length: questionCount },
        (_, questionIndex) => ({ number: questionIndex + 1 })
      );
      return {
        number: roundIndex + 1,
        questions
      };
    });

    // Filter out rounds with zero questions
    const validRounds = normalized.filter(round => round.questions.length > 0);

    if (!validRounds.length) {
      return null;
    }

    return { rounds: validRounds };
  }

  settings() {
    return this.repo.getSettings();
  }

  connected() {
    return [...this.players.values()]
      .filter(p => p.connected);
  }

  eligible() {
    return this.connected()
      .filter(p => p.eligibleFrom <= this.idx);
  }

  scoringPool() {
    return [...this.players.values()]
      .filter(p => p.eligibleFrom <= this.idx);
  }

  clearAuto() {
    if (this.autoTimer) {
      clearTimeout(this.autoTimer);
      this.autoTimer = null;
    }
  }

  // ---- free-answer game configuration ----

  configureFreeAnswerGame(rounds) {
    if (this.state !== 'LOBBY') {
      return false;
    }

    if (!Array.isArray(rounds) || !rounds.length) {
      return false;
    }

    const normalized = rounds.map(
      (round, roundIndex) => {
        const count = Number(round.count);

        return {
          number:
            Number.isInteger(round.number)
              ? round.number
              : roundIndex + 1,

          // A round now only carries a question count. The type of each
          // question (normal/blitz/duplet) is chosen by the operator at
          // launch time and stored on `order`/`current`, never here.
          questions:
            Number.isInteger(count) && count > 0
              ? Array.from(
                  { length: count },
                  (_, questionIndex) => ({
                    number: questionIndex + 1
                  })
                )
              // Legacy format (tests still send { questions: [...] }): keep
              // the questions but drop their per-question type — the runtime
              // panel decides the mode now.
              : Array.isArray(round.questions)
                ? round.questions.map(
                    (question, questionIndex) => ({
                      number:
                        Number.isInteger(question.number)
                          ? question.number
                          : questionIndex + 1
                    })
                  )
                : []
        };
      }
    );

    if (
      normalized.some(
        round =>
          !round.questions.length
      )
    ) {
      return false;
    }

    this.freeAnswerGame = {
      rounds: normalized
    };

    this.freeAnswerResults = new Map();

    return true;
  }

  clearFreeAnswerGame() {
    if (this.state !== 'LOBBY') {
      return false;
    }

    this.freeAnswerGame = null;
    this.freeAnswerResults = new Map();

    return true;
  }

  freeAnswerQuestionCount() {
    if (!this.freeAnswerGame) {
      return 0;
    }

    return this.freeAnswerGame.rounds.reduce(
      (total, round) =>
        total + round.questions.length,
      0
    );
  }

  // ---- players ----

  join(pin, nickname, socketId) {
    // With predefined teams, the "nickname" parameter is actually the PIN
    // and the "pin" parameter is ignored (kept for backward compatibility).
    // Players only enter their personal 4-digit PIN.
    const providedPin = String(nickname || '').trim();

    const teamName = this.pinToTeam.get(providedPin);

    if (!teamName) {
      return {
        error: {
          code: 'WRONG_PIN',
          message:
            'НЕВЕРНЫЙ ПИН — ПРОВЕРЬТЕ КОД КОМАНДЫ'
        }
      };
    }

    // Check if this team is already connected
    const existingPlayer = this.connected().find(
      p => p.nickname === teamName
    );

    if (existingPlayer) {
      return {
        error: {
          code: 'TEAM_CONNECTED',
          message:
            'ЭТА КОМАНДА УЖЕ ПОДКЛЮЧЕНА'
        }
      };
    }

    const player = {
      token:
        crypto
          .randomBytes(9)
          .toString('hex'),

      nickname: teamName,

      socketId,

      connected: true,

      // Whether the player's device reports an active internet connection
      // (mobile data / wifi to the outside world). Players must NOT use
      // mobile internet while playing — this flag lets the admin panel paint
      // them purple and the player screen block answer input.
      hasNetwork: false,

      // Timestamp of the last successful Socket.IO ping/pong heartbeat.
      // Used to show connection health in the admin panel.
      lastPing: Date.now(),

      score: 0,
      cumTimeMs: 0,

      eligibleFrom:
        this.state === 'LOBBY'
          ? 0
          : this.idx + 1,

      current: null,
      lastResult: null,

      joinedAt: Date.now()
    };

    this.players.set(
      player.token,
      player
    );

    this.bus.playersChanged({
      joined: player.nickname
    });

    return { player };
  }

  resume(token, socketId) {
    const p =
      this.players.get(token);

    if (!p) {
      return null;
    }

    p.connected = true;
    p.socketId = socketId;

    this.bus.playersChanged({});

    return p;
  }

  disconnectSocket(socketId) {
    const p =
      [...this.players.values()]
        .find(
          x => x.socketId === socketId
        );

    if (!p) {
      return;
    }

    p.connected = false;
    p.socketId = null;

    this.bus.playersChanged({});
  }

  // A player's device reports whether it currently has an internet
  // connection (mobile data / outside wifi). Used to warn the operator and
  // to block answer input on the player screen.
  setPlayerNetwork(socketId, hasNetwork) {
    const p =
      [...this.players.values()]
        .find(
          x => x.socketId === socketId
        );

    if (!p) {
      return false;
    }

    const next = !!hasNetwork;

    if (p.hasNetwork === next) {
      return false;
    }

    p.hasNetwork = next;
    p.lastPing = Date.now();

    this.bus.playersChanged({});

    return true;
  }

  // Update the last ping timestamp for a player (heartbeat).
  // Called when the server receives a ping/pong or custom ping event.
  updatePlayerPing(socketId) {
    const p =
      [...this.players.values()]
        .find(
          x => x.socketId === socketId
        );

    if (!p) {
      return false;
    }

    p.lastPing = Date.now();

    this.bus.playersChanged({});

    return true;
  }

  kick(token) {
    const p =
      this.players.get(token);

    if (!p) {
      return;
    }

    this.players.delete(token);

    if (p.socketId) {
      this.bus.kicked(p.socketId);
    }

    this.bus.playersChanged({});
  }

  // ---- game flow ----

  start() {
    if (this.state !== 'LOBBY') {
      return;
    }

    if (!this.connected().length) {
      return;
    }

    // Build freeAnswerGame from config if not already configured (allows
    // starting without --free-answer flag, using game_config.json rounds)
    if (
      !this.freeAnswerGame ||
      !this.freeAnswerGame.rounds.length
    ) {
      this.freeAnswerGame = this.buildFreeAnswerGameFromConfig();
    }

    if (
      !this.freeAnswerGame ||
      !this.freeAnswerGame.rounds.length
    ) {
      return;
    }

    this.order =
      this.freeAnswerGame.rounds.flatMap(
        round =>
          round.questions.map(
            question => ({
              roundNumber:
                round.number,

              questionNumber:
                question.number
            })
          )
      );

    if (!this.order.length) {
      return;
    }

    this.idx = -1;
    this.freeAnswerResults = new Map();

    for (
      const p of this.players.values()
    ) {
      p.score = 0;
      p.cumTimeMs = 0;
      p.current = null;
      p.lastResult = null;
      p.eligibleFrom = 0;

      delete p.freeAnswerDraft;
    }

    this.nextQuestion();
  }

  nextQuestion() {
    this.clearAuto();

    this.idx++;

    if (
      this.idx >=
      this.order.length
    ) {
      return this.podium();
    }

    this.current = Object.assign(
      {},
      this.order[this.idx],
      {
        type: this.pendingType
      }
    );

    this.qLimit = 60;

    this.freeAnswerPhase =
      'active';

    this.freeAnswerPhaseStart =
      Date.now();

    this.freeAnswerPhaseLimit =
      this.getActivePhaseLimit();

    this.freeAnswerSubQuestion = 1;

    this.freeAnswerPauseReason = null;
    this.freeAnswerRemainingMs = null;

    this.qStart =
      this.freeAnswerPhaseStart;

    this.state =
      'QUESTION_ACTIVE';

    for (
      const p of this.players.values()
    ) {
      p.current = null;
      p.lastResult = null;

      delete p.freeAnswerDraft;
    }

    // Create an answer/grading row for every team eligible for this question.
    // Drafts can then appear in the admin table while the question is active.
    const questionResults = new Map();

    for (const p of this.scoringPool()) {
      questionResults.set(p.token, {
        answer: '',
        correct: false
      });
    }

    this.freeAnswerResults.set(
      this.idx,
      questionResults
    );

    // After a blitz or duplet the mode panel falls back to "normal".
    if (
      this.pendingType !== 'normal'
    ) {
      this.pendingType = 'normal';
      this.bus.adminChanged();
    }

    this.bus.questionStart(
      this.questionStartPayload()
    );
  }

  getActivePhaseLimit() {
    if (
      this.current?.type ===
      'duplet'
    ) {
      return 30;
    }

    if (
      this.current?.type ===
      'blitz'
    ) {
      return 20;
    }

    return 60;
  }

  getSubQuestionCount() {
    if (
      this.current?.type ===
      'duplet'
    ) {
      return 2;
    }

    if (
      this.current?.type ===
      'blitz'
    ) {
      return 3;
    }

    return 1;
  }

  // Operator picks the mode (normal / blitz / duplet) for the NEXT question
  // from the 3-button panel. Only allowed while not actively running a
  // question; the change is pushed to admins so the panel stays in sync.
  setPendingType(type) {
    if (
      this.state !== 'LOBBY' &&
      this.state !== 'REVEAL'
    ) {
      return false;
    }

    if (
      !['normal', 'blitz', 'duplet'].includes(type)
    ) {
      return false;
    }

    this.pendingType = type;

    return true;
  }

  questionStartPayload(elapsedMs = 0) {
    const q = this.current;

    let remainingMs = null;

    if (this.freeAnswerPhase === 'paused') {
      // При паузе возвращаем сохранённый остаток.
      remainingMs = this.freeAnswerRemainingMs;
    } else if (this.freeAnswerPhase === 'active') {
      // При активной фазе вычисляем реальное оставшееся время.
      remainingMs = Math.max(
        0,
        this.freeAnswerPhaseLimit * 1000 - elapsedMs
      );
    } else if (this.freeAnswerPhase === 'recording') {
      // Клиент видит только 10 секунд.
      // Дополнительные 3 секунды остаются невидимыми.
      remainingMs = Math.max(
        0,
        FREE_ANSWER_RECORDING_SECONDS * 1000 - elapsedMs
      );
    }

    return {
      index: this.idx,

      qNum: this.idx + 1,
      total: this.order.length,

      freeAnswer: true,

      roundNumber: q?.roundNumber,
      questionNumber: q?.questionNumber,
      type: q?.type,

      timeLimit: this.qLimit,

      serverStartTime: this.qStart,
      elapsedMs,

      phase: this.freeAnswerPhase,
      subQuestion: this.freeAnswerSubQuestion,

      phaseTimeLimit: this.freeAnswerPhaseLimit,
      phaseStartTime: this.freeAnswerPhaseStart,

      pauseReason: this.freeAnswerPauseReason,
      remainingMs
    };
  }

  // ---- free-answer drafts and submissions ----

  updateFreeAnswerDraft(token, answer) {
    if (this.state !== 'QUESTION_ACTIVE') {
      return false;
    }

    const p = this.players.get(token);

    if (
      !p ||
      !p.connected ||
      p.eligibleFrom > this.idx ||
      p.current
    ) {
      return false;
    }

    const elapsedMs =
      Date.now() - this.freeAnswerPhaseStart;

    if (this.freeAnswerPhase === 'active') {
      if (elapsedMs >= this.freeAnswerPhaseLimit * 1000) {
        this.tick();
        return false;
      }
    } else if (this.freeAnswerPhase === 'recording') {
      if (elapsedMs >= FREE_ANSWER_RECORDING_TOTAL_MS) {
        this.finalizeFreeAnswer();
        return false;
      }
    } else if (this.freeAnswerPhase === 'paused') {
      // Allow drafting during pause (between subquestions or manual pause)
    } else {
      return false;
    }

    this.setFreeAnswerDraft(p, answer);

    // Drafts are intentionally kept out of freeAnswerResults: the admin's
    // round table must only show answers after the player presses SUBMIT
    // (see submitFreeAnswer / endFreeAnswerQuestion). A draft is preserved
    // on the player only, so it can be restored on resume or finalized
    // at the end of the question.

    return true;
  }

  setFreeAnswerDraft(player, answer) {
    player.freeAnswerDraft = String(answer ?? '');
  }

  submitFreeAnswer(token, answer) {
    if (this.state !== 'QUESTION_ACTIVE') {
      return;
    }

    const p = this.players.get(token);

    if (
      !p ||
      !p.connected ||
      p.eligibleFrom > this.idx
    ) {
      return;
    }

    const elapsedMs =
      Date.now() - this.freeAnswerPhaseStart;

    if (
      this.freeAnswerPhase === 'active' &&
      elapsedMs >= this.freeAnswerPhaseLimit * 1000
    ) {
      this.tick();
      return;
    }

    if (
      this.freeAnswerPhase === 'recording' &&
      elapsedMs >= FREE_ANSWER_RECORDING_TOTAL_MS
    ) {
      this.finalizeFreeAnswer();
      return;
    }

    if (
      this.freeAnswerPhase !== 'active' &&
      this.freeAnswerPhase !== 'recording' &&
      this.freeAnswerPhase !== 'paused'
    ) {
      return;
    }

    if (p.current) {
      return;
    }

    const value = String(answer ?? '');

    this.setFreeAnswerDraft(p, value);

    const result = this.freeAnswerResults
      .get(this.idx)
      ?.get(token);

    if (result) {
      result.answer = value;
    }

    p.current = {
      answer: value,
      elapsedMs:
        this.freeAnswerPhase === 'active'
          ? elapsedMs
          : this.qLimit * 1000,
      locked: true
    };

    this.bus.answerAck(p, { locked: true });
    this.bus.answeredCount(this.answeredCount());
    this.bus.adminChanged?.();
  }

  // Compatibility wrapper for server/index.js.
  pauseFreeAnswer() {
    return this.startFreeAnswerPause('manual');
  }

  startFreeAnswerPause(reason = 'manual') {
    if (
      this.state !==
      'QUESTION_ACTIVE'
    ) {
      return false;
    }

    if (
      this.freeAnswerPhase !==
      'active'
    ) {
      return false;
    }

    const elapsedMs =
      Date.now() -
      this.freeAnswerPhaseStart;

    const phaseDurationMs =
      this.freeAnswerPhaseLimit * 1000;

    /*
     * If the timer has already expired,
     * handle the automatic transition directly.
     * Do not call tick() here: it can call this
     * method again and cause infinite recursion.
     */
    if (elapsedMs >= phaseDurationMs) {
      if (
        this.freeAnswerSubQuestion <
        this.getSubQuestionCount()
      ) {
        this.freeAnswerPauseReason =
          'between-subquestions';

        this.freeAnswerRemainingMs = null;

        this.freeAnswerPhase =
          'paused';

        this.freeAnswerPhaseStart =
          Date.now();

        this.freeAnswerPhaseLimit = 0;

        // Clear p.current so players can submit answers during the pause phase.
        // The previous answer submitted during active phase is preserved in
        // freeAnswerResults, but p.current would block new submissions.
        for (const p of this.players.values()) {
          p.current = null;
        }

        this.bus.freeAnswerPhase({
          phase: 'paused',

          subQuestion:
            this.freeAnswerSubQuestion,

          pauseReason:
            this.freeAnswerPauseReason,

          remainingMs:
            this.freeAnswerRemainingMs
        });

        return true;
      }

      return this.finishFreeAnswerActive();
    }

    this.freeAnswerPauseReason =
      reason === 'between-subquestions'
        ? 'between-subquestions'
        : 'manual';

    if (
      this.freeAnswerPauseReason ===
      'manual'
    ) {
      this.freeAnswerRemainingMs =
        Math.max(
          0,
          phaseDurationMs - elapsedMs
        );
    } else {
      this.freeAnswerRemainingMs = null;
    }

    this.freeAnswerPhase =
      'paused';

    this.freeAnswerPhaseStart =
      Date.now();

    this.freeAnswerPhaseLimit = 0;

    this.bus.freeAnswerPhase({
      phase: 'paused',

      subQuestion:
        this.freeAnswerSubQuestion,

      pauseReason:
        this.freeAnswerPauseReason,

      remainingMs:
        this.freeAnswerRemainingMs
    });

    return true;
  }

  resumeFreeAnswer() {
    if (
      this.state !== 'QUESTION_ACTIVE' ||
      this.freeAnswerPhase !== 'paused'
    ) {
      return false;
    }

    const maxSubQuestions = this.getSubQuestionCount();
    const isBetweenSubQuestions =
      this.freeAnswerPauseReason === 'between-subquestions';

    let elapsedMs = 0;

    if (isBetweenSubQuestions) {
      // Автоматическая пауза между частями duplet/blitz:
      // начинаем следующую часть с полным временем.
      const nextSubQuestion = this.freeAnswerSubQuestion + 1;

      if (nextSubQuestion > maxSubQuestions) {
        return this.finishFreeAnswerActive();
      }

      this.freeAnswerSubQuestion = nextSubQuestion;
      this.freeAnswerPhaseLimit = this.getActivePhaseLimit();
      this.freeAnswerPhaseStart = Date.now();
    } else {
      // Ручная пауза: сохраняем исходную длительность фазы,
      // а прошедшее до паузы время восстанавливаем через phaseStart.
      const originalLimit = this.getActivePhaseLimit();
      const remainingMs =
        this.freeAnswerRemainingMs ?? originalLimit * 1000;

      if (remainingMs <= 0) {
        if (this.freeAnswerSubQuestion < maxSubQuestions) {
          this.freeAnswerPauseReason = 'between-subquestions';
          this.freeAnswerRemainingMs = null;
          return this.resumeFreeAnswer();
        }

        return this.finishFreeAnswerActive();
      }

      this.freeAnswerPhaseLimit = originalLimit;
      elapsedMs = Math.max(0, originalLimit * 1000 - remainingMs);
      this.freeAnswerPhaseStart = Date.now() - elapsedMs;
    }

    this.freeAnswerPhase = 'active';
    this.freeAnswerPauseReason = null;
    this.freeAnswerRemainingMs = null;

    elapsedMs = Math.max(0, Date.now() - this.freeAnswerPhaseStart);

    const phaseDurationMs = this.freeAnswerPhaseLimit * 1000;
    const remainingMs = Math.max(0, phaseDurationMs - elapsedMs);

    this.bus.freeAnswerPhase({
      phase: 'active',
      subQuestion: this.freeAnswerSubQuestion,
      timeLimit: this.freeAnswerPhaseLimit,
      phaseTimeLimit: this.freeAnswerPhaseLimit,
      elapsedMs,
      remainingMs,
      serverStartTime: this.freeAnswerPhaseStart
    });

    return true;
  }

  finishFreeAnswerActive() {
    if (
      this.state !==
      'QUESTION_ACTIVE'
    ) {
      return false;
    }

    if (
      this.freeAnswerPhase !== 'active' &&
      this.freeAnswerPhase !== 'paused'
    ) {
      return false;
    }

    this.freeAnswerPhase =
      'recording';

    this.freeAnswerPhaseStart =
      Date.now();

    this.freeAnswerPhaseLimit =
      FREE_ANSWER_RECORDING_SECONDS;

    this.freeAnswerPauseReason = null;
    this.freeAnswerRemainingMs = null;

    for (
      const p of this.players.values()
    ) {
      // Submitted answers remain unchanged.
      if (p.current) {
        p.freeAnswerDraft =
          p.current.answer;
      } else if (p.freeAnswerDraft === undefined) {
        p.freeAnswerDraft = '';
      }
    }

    this.bus.freeAnswerPhase({
      phase: 'recording',

      subQuestion:
        this.freeAnswerSubQuestion,

      // The client displays only 10 seconds.
      timeLimit:
        FREE_ANSWER_RECORDING_SECONDS,

      serverStartTime:
        this.freeAnswerPhaseStart
    });

    return true;
  }

  finalizeFreeAnswer() {
    if (
      this.state !==
      'QUESTION_ACTIVE'
    ) {
      return false;
    }

    if (
      this.freeAnswerPhase !==
      'recording'
    ) {
      return false;
    }

    for (
      const p of this.players.values()
    ) {
      // Preserve already submitted answers.
      if (p.current) {
        delete p.freeAnswerDraft;
        continue;
      }

      const answer =
        p.freeAnswerDraft ?? '';

      // A non-empty draft becomes the final answer.
      // Empty drafts are not counted as submitted answers.
      if (answer.trim().length > 0) {
        p.current = {
          answer,

          elapsedMs:
            this.qLimit * 1000,

          locked: true
        };
      }

      delete p.freeAnswerDraft;
    }

    this.freeAnswerPauseReason = null;
    this.freeAnswerRemainingMs = null;

    this.endFreeAnswerQuestion();

    return true;
  }

  endFreeAnswerQuestion() {
    if (
      this.state !==
      'QUESTION_ACTIVE'
    ) {
      return false;
    }

    this.clearAuto();

    this.state = 'REVEAL';

    this.freeAnswerPhase = null;
    this.freeAnswerPauseReason = null;
    this.freeAnswerRemainingMs = null;

    // Normal flow (endRound → REVEAL): next() should advance to next question
    this.revealFromSkipOrRestart = false;

    // Reuse the records created at question start. This is important:
    // an administrator may already have graded an answer during the question.
    const results =
      this.freeAnswerResults.get(this.idx) ||
      new Map();

    for (const p of this.scoringPool()) {
      const answer =
        p.current?.answer ??
        p.freeAnswerDraft ??
        '';

      p.lastResult = {
        answered: !!p.current || answer.trim().length > 0,
        answer
      };

      const result = results.get(p.token) || {
        answer: '',
        correct: false
      };

      result.answer = answer;
      results.set(p.token, result);
    }

    this.freeAnswerResults.set(
      this.idx,
      results
    );

    this.bus.questionEnd({
      freeAnswer: true,
      questionIndex: this.idx
    });

    this.bus.adminChanged?.();

    return true;
  }

  // ---- manual grading ----

  gradeFreeAnswer(
    questionIndex,
    token
  ) {
    if (
      !Number.isInteger(questionIndex) ||
      questionIndex < 0 ||
      questionIndex > this.idx ||
      ![
        'QUESTION_ACTIVE',
        'REVEAL'
      ].includes(this.state)
    ) {
      return false;
    }

    const results =
      this.freeAnswerResults.get(questionIndex);

    const player =
      this.players.get(token);

    if (!results || !player) {
      return false;
    }

    let result = results.get(token);

    // If no result yet, create one — admin can mark empty answer as correct
    if (!result) {
      result = { answer: '', correct: false };
      results.set(token, result);
    }

    // Toggle the mark: first click awards one point, second click removes it.
    result.correct = !result.correct;
    player.score += result.correct ? 1 : -1;

    this.bus.adminChanged?.();

    return true;
  }

  freeAnswerGradingSnapshot(
    questionIndex = this.idx
  ) {
    const results =
      this.freeAnswerResults.get(
        questionIndex
      );

    if (!results) {
      return [];
    }

    return [
      ...results.entries()
    ].map(
      ([token, result]) => {
        const player =
          this.players.get(token);

        return {
          token,

          nickname:
            player?.nickname ??
            '',

          answer:
            result.answer,

          correct:
            result.correct,

          score:
            player?.score ??
            0
        };
      }
    );
  }

  answeredCount() {
    const eligible =
      this.eligible();

    return {
      answered:
        eligible.filter(
          p => p.current
        ).length,

      total:
        eligible.length
    };
  }

  // ---- timer ----

  tick() {
    if (
      this.state !==
      'QUESTION_ACTIVE'
    ) {
      return;
    }

    if (
      this.freeAnswerPhase ===
      'active'
    ) {
      const elapsedMs =
        Date.now() -
        this.freeAnswerPhaseStart;

      if (
        elapsedMs >=
        this.freeAnswerPhaseLimit *
          1000
      ) {
        if (
          this.freeAnswerSubQuestion <
          this.getSubQuestionCount()
        ) {
          /*
           * Timer expired before the last part:
           * pause automatically between subquestions.
           * Resume will start the next subquestion.
           */
          this.startFreeAnswerPause(
            'between-subquestions'
          );
        } else {
          this.finishFreeAnswerActive();
        }
      }

      return;
    }

    if (
      this.freeAnswerPhase ===
      'recording'
    ) {
      const elapsedMs =
        Date.now() -
        this.freeAnswerPhaseStart;

      if (
        elapsedMs >=
        FREE_ANSWER_RECORDING_TOTAL_MS
      ) {
        this.finalizeFreeAnswer();
      }
    }
  }

  // ---- podium ----

  next() {
    if (
      this.state !== 'REVEAL'
    ) {
      return;
    }

    if (this.revealFromSkipOrRestart) {
      // After skip() or restartCurrentQuestion(), we're already at the right question.
      // Start it without advancing idx.
      this.startCurrentQuestion();
      this.revealFromSkipOrRestart = false;
    } else {
      // Normal flow: advance to next question.
      this.nextQuestion();
    }
  }

  // Start the question at the current idx (without advancing idx).
  // Used by next() when we're already positioned at the right question in REVEAL state.
  startCurrentQuestion() {
    this.clearAuto();

    // Check if we have a valid question at current idx
    if (
      this.idx < 0 ||
      this.idx >= this.order.length
    ) {
      return;
    }

    this.current = Object.assign(
      {},
      this.order[this.idx],
      {
        type: this.pendingType
      }
    );

    this.qLimit = 60;

    this.freeAnswerPhase =
      'active';

    this.freeAnswerPhaseStart =
      Date.now();

    this.freeAnswerPhaseLimit =
      this.getActivePhaseLimit();

    this.freeAnswerSubQuestion = 1;

    this.freeAnswerPauseReason = null;
    this.freeAnswerRemainingMs = null;

    this.qStart =
      this.freeAnswerPhaseStart;

    this.state =
      'QUESTION_ACTIVE';

    for (
      const p of this.players.values()
    ) {
      p.current = null;
      p.lastResult = null;

      delete p.freeAnswerDraft;
    }

    // Create an answer/grading row for every team eligible for this question.
    // Drafts can then appear in the admin table while the question is active.
    const questionResults = new Map();

    for (const p of this.scoringPool()) {
      questionResults.set(p.token, {
        answer: '',
        correct: false
      });
    }

    this.freeAnswerResults.set(
      this.idx,
      questionResults
    );

    // After a blitz or duplet the mode panel falls back to "normal".
    if (
      this.pendingType !== 'normal'
    ) {
      this.pendingType = 'normal';
      this.bus.adminChanged();
    }

    this.bus.questionStart(
      this.questionStartPayload()
    );
  }

  skip() {
    if (
      this.state !==
      'QUESTION_ACTIVE'
    ) {
      return;
    }

    // Skip goes to initial state of NEXT question (REVEAL for next idx)
    // Admin can then choose type and press "next" to start it
    this.clearAuto();

    this.idx++;

    if (
      this.idx >=
      this.order.length
    ) {
      return this.podium();
    }

    // Prepare the next question but don't start it yet - stay in REVEAL
    this.current = Object.assign(
      {},
      this.order[this.idx],
      {
        type: this.pendingType
      }
    );

    // After a blitz or duplet the mode panel falls back to "normal"
    if (
      this.pendingType !== 'normal'
    ) {
      this.pendingType = 'normal';
      this.bus.adminChanged();
    }

    // Clear player drafts and results for the new question
    for (
      const p of this.players.values()
    ) {
      p.current = null;
      p.lastResult = null;
      delete p.freeAnswerDraft;
    }

    // Create answer/grading row for the new question
    const questionResults = new Map();
    for (const p of this.scoringPool()) {
      questionResults.set(p.token, {
        answer: '',
        correct: false
      });
    }
    this.freeAnswerResults.set(this.idx, questionResults);

    this.state = 'REVEAL';
    this.freeAnswerPhase = null;
    this.freeAnswerPauseReason = null;
    this.freeAnswerRemainingMs = null;

    // Mark that we entered REVEAL via skip - next() should start current question
    this.revealFromSkipOrRestart = true;

    this.bus.questionEnd({
      freeAnswer: true,
      questionIndex: this.idx - 1 // The question that was skipped
    });

    this.bus.adminChanged?.();
  }

  // Restart current question to initial state (same question number)
  // Admin can then choose type and press "start" to begin it again
  restartCurrentQuestion() {
    if (
      this.state !== 'QUESTION_ACTIVE'
    ) {
      return;
    }

    this.clearAuto();

    // Reset current question state but keep same idx
    this.current = Object.assign(
      {},
      this.order[this.idx],
      {
        type: this.pendingType
      }
    );

    // After a blitz or duplet the mode panel falls back to "normal"
    if (
      this.pendingType !== 'normal'
    ) {
      this.pendingType = 'normal';
      this.bus.adminChanged();
    }

    // Clear player drafts and results for the current question
    for (
      const p of this.players.values()
    ) {
      p.current = null;
      p.lastResult = null;
      delete p.freeAnswerDraft;
    }

    // Create fresh answer/grading row for the current question
    const questionResults = new Map();
    for (const p of this.scoringPool()) {
      questionResults.set(p.token, {
        answer: '',
        correct: false
      });
    }
    this.freeAnswerResults.set(this.idx, questionResults);

    this.state = 'REVEAL';
    this.freeAnswerPhase = null;
    this.freeAnswerPauseReason = null;
    this.freeAnswerRemainingMs = null;

    // Mark that we entered REVEAL via restart - next() should start current question
    this.revealFromSkipOrRestart = true;

    this.bus.questionEnd({
      freeAnswer: true,
      questionIndex: this.idx,
      restarted: true
    });

    this.bus.adminChanged?.();
  }

  endRound() {
    if (
      this.state !==
      'QUESTION_ACTIVE'
    ) {
      return false;
    }

    /*
     * If recording is already in progress,
     * finalize it immediately.
     */
    if (
      this.freeAnswerPhase ===
      'recording'
    ) {
      return this.finalizeFreeAnswer();
    }

    /*
     * Otherwise start the final recording phase.
     * This also allows the operator to end a round
     * while the timer is paused.
     */
    return this.finishFreeAnswerActive();
  }

  podium() {
    this.clearAuto();

    this.state =
      'PODIUM';

    this.freeAnswerPhase = null;
    this.freeAnswerPauseReason = null;
    this.freeAnswerRemainingMs = null;

    const payload =
      this.podiumPayload();

    this.bus.gameOver(
      payload
    );

    const { ranks } =
      rankPlayers(
        this.connected()
      );

    for (
      const p of this.connected()
    ) {
      if (p.socketId) {
        this.bus.personalRank(
          p,
          {
            rank:
              ranks.get(
                p.token
              ),

            score:
              p.score,

            phase:
              'podium'
          }
        );
      }
    }
  }

  podiumPayload() {
    const { list, ranks } =
      rankPlayers(
        this.connected()
      );

    const standings =
      list.map(p => ({
        rank:
          ranks.get(
            p.token
          ),

        nickname:
          p.nickname,

        score:
          p.score
      }));

    return {
      podium:
        standings.slice(
          0,
          3
        ),

      standings
    };
  }

  endGame() {
    if (
      this.state === 'PODIUM' ||
      this.state === 'LOBBY'
    ) {
      return;
    }

    this.podium();
  }

  newGame() {
    if (
      this.state !==
      'PODIUM'
    ) {
      return;
    }

    this.state =
      'LOBBY';

    this.order = [];
    this.idx = -1;
    this.current = null;

    this.freeAnswerPhase = null;
    this.freeAnswerPhaseStart = 0;
    this.freeAnswerPhaseLimit = 0;
    this.freeAnswerSubQuestion = 0;

    this.freeAnswerPauseReason = null;
    this.freeAnswerRemainingMs = null;

    this.freeAnswerResults =
      new Map();

    this.bus.stateChange(
      'LOBBY'
    );

    this.bus.playersChanged({});
  }

  // ---- snapshots for reconnecting clients ----

  presenterSnapshot() {
    const presenterConfig = this.loadPresenterConfig();
    const settings = this.settings();

    const snap = {
      state:
        this.state,

      pin:
        this.pin,

      // All configured teams for the presenter
      teams:
        this.teams.map(t => ({ name: t.name, pin: t.pin })),

      players:
        this.connected()
          .sort(
            (a, b) =>
              a.joinedAt -
              b.joinedAt
          )
          .map(p => ({
            nickname:
              p.nickname
          })),

      sound:
        settings.sound,

      accent:
        presenterConfig.accent || settings.accent,

      bankName:
        presenterConfig.bankName || settings.bankName
    };

    if (
      this.state ===
        'QUESTION_ACTIVE' &&
      this.current
    ) {
      snap.question =
        this.questionStartPayload(
          this.freeAnswerPhase ===
            'paused'
            ? 0
            : Date.now() -
              this.freeAnswerPhaseStart
        );

      snap.answered =
        this.answeredCount();
    } else if (
      this.state ===
      'PODIUM'
    ) {
      snap.podium =
        this.podiumPayload();
    }

    return snap;
  }

  adminSnapshot() {
    // Build ranks from connected players only
    const { ranks } =
      rankPlayers([
        ...this.players.values()
      ]);

    // Build player list in the SAME ORDER as the config file (teams.json).
    // For each configured team, use the connected player if present,
    // otherwise emit a placeholder (not connected, score 0).
    const connectedPlayers = [...this.players.values()];
    const playerByName = new Map(
      connectedPlayers.map(p => [p.nickname, p])
    );

    const allPlayers = [];

    for (const team of this.teams) {
      const p = playerByName.get(team.name);

      if (p) {
        allPlayers.push({
          token: p.token,
          nickname: p.nickname,
          score: p.score,
          connected: p.connected,
          hasNetwork: p.hasNetwork,
          lastPing: p.lastPing,
          answered: !!p.current,
          rank: ranks.get(p.token),
          isPlaceholder: false
        });
      } else {
        // Generate a placeholder token for this team (deterministic based on PIN)
        allPlayers.push({
          token: `team-${team.pin}`,
          nickname: team.name,
          score: 0,
          connected: false,
          hasNetwork: false,
          lastPing: 0,
          answered: false,
          rank: null,
          isPlaceholder: true
        });
      }
    }

    return {
      state:
        this.state,

      pin:
        this.pin,

      // All configured teams for the join screen
      teams:
        this.teams.map(t => ({ name: t.name, pin: t.pin })),

      // Rounds from config (question counts per round)
      rounds:
        this.loadRounds(),

      // Whether free-answer manual configuration is enabled
      enableFreeAnswer:
        this.enableFreeAnswer,

      freeAnswerGame:
        this.freeAnswerGame,

      pendingType:
        this.pendingType,

      qNum:
        this.idx + 1,

      qTotal:
        this.order.length,

      currentIndex:
        this.idx,

      currentQuestion:
        this.current
          ? {
              roundNumber:
                this.current
                  .roundNumber,

              questionNumber:
                this.current
                  .questionNumber,

              type:
                this.current.type
            }
          : null,

      freeAnswerPhase:
        this.freeAnswerPhase,

      freeAnswerSubQuestion:
        this.freeAnswerSubQuestion,

      freeAnswerPhaseStart:
        this.freeAnswerPhaseStart,

      freeAnswerPhaseLimit:
        this.freeAnswerPhaseLimit,

      freeAnswerPauseReason:
        this.freeAnswerPauseReason,

      freeAnswerRemainingMs:
        this.freeAnswerRemainingMs,

      players: allPlayers,

      connectedCount:
        this.connected()
          .length,

      settings:
        this.settings(),

      // Full answer matrix for the admin's round table.
      // Include all configured teams, not just connected ones.
      freeAnswerAnswers:
        this.order.map((_, questionIndex) => {
          const grading = this.freeAnswerGradingSnapshot(questionIndex);
          // Add placeholder entries for unconnected teams
          const allAnswers = [...grading];
          for (const team of this.teams) {
            if (!grading.some(g => g.nickname === team.name)) {
              allAnswers.push({
                token: `team-${team.pin}`,
                nickname: team.name,
                answer: '',
                correct: false,
                score: 0,
                isPlaceholder: true
              });
            }
          }
          return {
            questionIndex,
            answers: allAnswers
          };
        }),

      // Keep the legacy current-question field for existing admin code.
      freeAnswerGrading: (() => {
        const grading = this.freeAnswerGradingSnapshot();
        // Add placeholder entries for unconnected teams
        const allAnswers = [...grading];
        for (const team of this.teams) {
          if (!grading.some(g => g.nickname === team.name)) {
            allAnswers.push({
              token: `team-${team.pin}`,
              nickname: team.name,
              answer: '',
              correct: false,
              score: 0,
              isPlaceholder: true
            });
          }
        }
        return allAnswers;
      })()
    };
  }

  // Results snapshot for public /results page — read-only view.
  // This mirrors the admin data structure but only includes what's needed
  // for the results table display, without requiring admin auth.
  resultsSnapshot() {
    const { ranks } =
      rankPlayers([
        ...this.players.values()
      ]);

    const allPlayers = [];

    for (const team of this.teams) {
      const p = [...this.players.values()].find(
        x => x.nickname === team.name
      );

      if (p) {
        allPlayers.push({
          token: p.token,
          nickname: p.nickname,
          score: p.score,
          connected: p.connected,
          rank: ranks.get(p.token)
        });
      } else {
        allPlayers.push({
          token: `team-${team.pin}`,
          nickname: team.name,
          score: 0,
          connected: false,
          rank: null
        });
      }
    }

    return {
      state: this.state,
      pin: this.pin,
      teams: this.teams.map(t => ({ name: t.name, pin: t.pin })),
      rounds: this.loadRounds(),
      enableFreeAnswer: this.enableFreeAnswer,
      freeAnswerGame: this.freeAnswerGame,
      pendingType: this.pendingType,
      qNum: this.idx + 1,
      qTotal: this.order.length,
      currentIndex: this.idx,
      currentQuestion: this.current
        ? {
            roundNumber: this.current.roundNumber,
            questionNumber: this.current.questionNumber,
            type: this.current.type
          }
        : null,
      freeAnswerPhase: this.freeAnswerPhase,
      freeAnswerSubQuestion: this.freeAnswerSubQuestion,
      freeAnswerPhaseStart: this.freeAnswerPhaseStart,
      freeAnswerPhaseLimit: this.freeAnswerPhaseLimit,
      freeAnswerPauseReason: this.freeAnswerPauseReason,
      freeAnswerRemainingMs: this.freeAnswerRemainingMs,
      players: allPlayers,
      connectedCount: this.connected().length,
      settings: this.settings(),
      // For results table: flat answers array keyed by question index
      // Each entry: { questionIndex, answers: [{ token, nickname, answer, correct }] }
      // Include placeholder entries for unconnected teams (like adminSnapshot)
      answers: this.order.map((_, questionIndex) => {
        const results = this.freeAnswerGradingSnapshot(questionIndex);
        // Add placeholder entries for unconnected teams
        const allAnswers = results.map(r => ({
          token: r.token,
          nickname: r.nickname,
          answer: r.answer,
          correct: r.correct
        }));
        for (const team of this.teams) {
          if (!results.some(r => r.nickname === team.name)) {
            allAnswers.push({
              token: `team-${team.pin}`,
              nickname: team.name,
              answer: '',
              correct: false,
              isPlaceholder: true
            });
          }
        }
        return {
          questionIndex,
          answers: allAnswers
        };
      })
    };
  }

  playerSnapshot(p) {
    const snap = {
      token:
        p.token,

      nickname:
        p.nickname,

      state:
        this.state,

      score:
        p.score,

      playerCount:
        this.connected()
          .length,

      eligibleFrom:
        p.eligibleFrom,

      currentIndex:
        this.idx,

      sound:
        this.settings().sound,

      accent:
        this.settings().accent,

      bankName:
        this.loadPresenterConfig().bankName || this.settings().bankName,

      networkProtection:
        this.settings().networkProtection
    };

    const { ranks } =
      rankPlayers(
        this.connected()
      );

    snap.rank =
      ranks.get(
        p.token
      ) || null;

    const eligibleNow =
      p.eligibleFrom <=
      this.idx;

    if (
      this.state ===
        'QUESTION_ACTIVE' &&
      this.current &&
      eligibleNow
    ) {
      snap.question =
        this.questionStartPayload(
          this.freeAnswerPhase ===
            'paused'
            ? 0
            : Date.now() -
              this.freeAnswerPhaseStart
        );

      snap.freeAnswer = {
        locked:
          !!p.current,

        answer:
          p.current?.answer ??
          p.freeAnswerDraft ??
          ''
      };
    }

    return snap;
  }
}

module.exports = {
  GameSession
};
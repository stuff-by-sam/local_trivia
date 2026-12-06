'use strict';

/* End-to-end tests for the question-management features:

   1. SKIP ("ПРОПУСТИТЬ ВОПРОС") goes to the initial state of the NEXT
      question — REVEAL with the next question number, where the operator can
      choose a type and press "next" to begin it.
   2. RESTART ("ЗАНОВО") resets the CURRENT question to its initial state —
      REVEAL with the SAME question number, where the operator can choose a
      type and begin it again.

   It boots a real server on a scratch database and drives it with real
   Socket.IO clients, exactly like the chgk test does. */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const io = require('socket.io-client');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.TEST_PORT) || 3199;
const BASE = `http://127.0.0.1:${PORT}`;

let srv, tmpDir, logs = '';

const sleep = ms => new Promise(r => setTimeout(r, ms));

function connect(opts) {
  return io(BASE, Object.assign({ transports: ['websocket'], forceNew: true }, opts));
}

function connected(socket, ms = 5000) {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), ms);
    socket.once('connect', () => { clearTimeout(timer); resolve(true); });
  });
}

function waitFor(socket, event, ms = 5000) {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), ms);
    socket.once(event, payload => { clearTimeout(timer); resolve(payload); });
  });
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-skip-test-'));
  srv = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { PORT: String(PORT), TRIVIA_DB: path.join(tmpDir, 'test.sqlite') }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  srv.stdout.on('data', d => { logs += d; });
  srv.stderr.on('data', d => { logs += d; });

  for (let i = 0; i < 60; i++) {
    try { await fetch(BASE + '/'); return; } catch { await sleep(250); }
  }
  throw new Error('server did not start:\n' + logs);
});

after(() => {
  if (srv) srv.kill('SIGKILL');
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function refresh(admin) {
  const p = waitFor(admin, 'admin:sync');
  admin.emit('admin:hello');
  return p;
}

// Boot a game with one question and one joined player, and start it.
// Returns { admin, player }.
async function startOneQuestionGame() {
  const admin = connect();
  assert.equal(await connected(admin), true);
  admin.emit('admin:hello');
  const snap = await waitFor(admin, 'admin:sync');
  assert.ok(snap, 'admin:sync arrives on loopback');
  const pin = snap.pin;

  admin.emit('host:configureFreeAnswer', {
    rounds: [{ number: 1, questions: [{ number: 1, type: 'normal' }] }]
  });
  await sleep(200);

  const player = connect();
  await connected(player);
  player.emit('join', { pin, nickname: 'TEST' });
  assert.ok(await waitFor(player, 'joined'), 'player joins');

  admin.emit('host:start');
  assert.ok(await waitFor(player, 'questionStart'), 'question starts');

  return { admin, player };
}

test('SKIP goes to REVEAL of the NEXT question (not the current one)', async () => {
  const admin = connect();
  assert.equal(await connected(admin), true);
  admin.emit('admin:hello');
  let snap = await waitFor(admin, 'admin:sync');
  assert.ok(snap, 'admin:sync arrives on loopback');
  const pin = snap.pin;

  // Two questions so there is a "next" to skip to.
  admin.emit('host:configureFreeAnswer', {
    rounds: [{ number: 1, questions: [
      { number: 1, type: 'normal' },
      { number: 2, type: 'normal' }
    ] }]
  });
  await sleep(200);

  const player = connect();
  await connected(player);
  player.emit('join', { pin, nickname: 'SKIP' });
  assert.ok(await waitFor(player, 'joined'), 'player joins');

  admin.emit('host:start');
  assert.ok(await waitFor(player, 'questionStart'), 'question 1 starts');

  snap = await refresh(admin);
  assert.equal(snap.state, 'QUESTION_ACTIVE', 'active on question 1');
  assert.equal(snap.qNum, 1, 'admin sees question 1');

  // The operator presses SKIP.
  const ended = waitFor(player, 'questionEnd');
  admin.emit('host:skip');
  assert.ok(await ended, 'questionEnd is broadcast to players');

  snap = await refresh(admin);
  assert.equal(snap.state, 'REVEAL', 'SKIP lands in REVEAL');
  assert.equal(snap.qNum, 2, 'REVEAL is the NEXT question number (2), not 1');
  assert.equal(snap.currentIndex, 1, 'the current index advanced');

  // From REVEAL, the operator presses next to actually start question 2.
  const q2 = waitFor(player, 'questionStart');
  admin.emit('host:next');
  assert.ok(await q2, 'host:next starts question 2');
  snap = await refresh(admin);
  assert.equal(snap.state, 'QUESTION_ACTIVE', 'question 2 is active');
  assert.equal(snap.qNum, 2, 'admin agrees we are on question 2');

  player.close();
  admin.close();
});

test('RESTART resets the CURRENT question to REVEAL with the SAME number', async () => {
  const { admin, player } = await startOneQuestionGame();

  let snap = await refresh(admin);
  assert.equal(snap.state, 'QUESTION_ACTIVE', 'active before restart');
  assert.equal(snap.qNum, 1, 'on question 1 before restart');

  // Type a draft, then restart.
  player.emit('updateFreeAnswerDraft', { answer: 'ЧЕРНОВИК' });
  await sleep(300);

  const ended = waitFor(player, 'questionEnd');
  admin.emit('host:restartQuestion');
  const endPayload = await ended;
  assert.ok(endPayload, 'questionEnd is broadcast to players');
  assert.equal(endPayload.restarted, true, 'questionEnd carries restarted:true');

  snap = await refresh(admin);
  assert.equal(snap.state, 'REVEAL', 'RESTART lands in REVEAL');
  assert.equal(snap.qNum, 1, 'REVEAL keeps the SAME question number (1), not 2');
  assert.equal(snap.currentIndex, 0, 'the current index did not advance');

  // The restarted question's grading row is fresh: the draft is gone.
  const row = (snap.freeAnswerAnswers || []).find(r => r.questionIndex === 0);
  const answers = row ? row.answers : {};
  assert.equal(
    Object.values(answers).find(a => a.answer),
    undefined,
    'the restarted question has no answers (draft cleared)'
  );

  // From REVEAL, the operator presses next to start the SAME question again.
  const q1 = waitFor(player, 'questionStart');
  admin.emit('host:next');
  assert.ok(await q1, 'host:next starts the same question again');
  snap = await refresh(admin);
  assert.equal(snap.state, 'QUESTION_ACTIVE', 'question 1 is active again');
  assert.equal(snap.qNum, 1, 'we are still on question 1 after restart + next');

  player.close();
  admin.close();
});

test('RESTART is ignored unless a question is active', async () => {
  const admin = connect();
  assert.equal(await connected(admin), true);
  admin.emit('admin:hello');
  const snap = await waitFor(admin, 'admin:sync');
  assert.ok(snap, 'admin:sync arrives on loopback');

  // We are in LOBBY (or whatever state) — restart must be a no-op.
  const stateBefore = snap.state;
  admin.emit('host:restartQuestion');
  await sleep(300);
  const after = await refresh(admin);
  assert.equal(after.state, stateBefore, 'restart is a no-op outside QUESTION_ACTIVE');

  admin.close();
});

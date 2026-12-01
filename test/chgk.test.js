'use strict';

/* End-to-end test for the ЧГК (free-answer) flow and the two regressions that
   were fixed in the admin panel:

   1. A draft typed into the answer box must NOT appear in the admin's round
      table until the player presses SUBMIT (the table reflects
      freeAnswerResults, and drafts live on the player only).
   2. After REVEAL the operator goes straight to the next question — there is
      no LEADERBOARD state any more.

   It boots a real server on a scratch database and drives it with real
   Socket.IO clients, exactly like the trivia smoke test does.

   The free-answer phase flow is:
     host:start            → QUESTION_ACTIVE (active)
     host:endRound         → recording phase
     host:endRound again   → finalizeFreeAnswer() → REVEAL
     host:next             → next question (or podium)

   The admin panel no longer emits admin:sync for draft updates (that is the
   fix), so to read the current state we re-emit admin:hello, which makes the
   server push a fresh admin:sync. */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const io = require('socket.io-client');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.TEST_PORT) || 3198;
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
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chgk-test-'));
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

// Ask the server for a fresh admin snapshot and return it.
async function refresh(admin) {
  const p = waitFor(admin, 'admin:sync');
  admin.emit('admin:hello');
  return p;
}

// Drive the session back to LOBBY so the next test starts clean.
async function resetToLobby(admin) {
  let snap = await refresh(admin);
  if (snap.state === 'LOBBY') return;
  if (snap.state !== 'PODIUM') {
    admin.emit('host:end'); // → PODIUM
    await sleep(200);
  }
  admin.emit('host:newGame'); // PODIUM → LOBBY
  await sleep(200);
}

// The admin table exposes freeAnswerAnswers[questionIndex].answers as a
// { [token]: { answer, correct } } map.
function answersFor(snap, questionIndex) {
  const row = (snap.freeAnswerAnswers || []).find(r => r.questionIndex === questionIndex);
  return row ? row.answers : {};
}

test('a draft is not shown in the admin table until SUBMIT', async () => {
  const admin = connect();
  assert.equal(await connected(admin), true);
  admin.emit('admin:hello');
  let snap = await waitFor(admin, 'admin:sync');
  assert.ok(snap, 'admin:sync arrives on loopback');
  const pin = snap.pin;

  admin.emit('host:configureFreeAnswer', {
    rounds: [{ number: 1, questions: [{ number: 1, type: 'normal' }] }]
  });
  await sleep(200);

  const player = connect();
  await connected(player);
  player.emit('join', { pin, nickname: 'DRAFT' });
  const joined = await waitFor(player, 'joined');
  assert.ok(joined, 'player joins with the right PIN');

  admin.emit('host:start');
  const started = await waitFor(player, 'questionStart');
  assert.ok(started, 'host:start begins the free-answer game');

  // Type a draft but do NOT press submit.
  player.emit('updateFreeAnswerDraft', { answer: 'ЧЕРНОВИК' });
  await sleep(300);

  snap = await refresh(admin);
  let entry = Object.values(answersFor(snap, 0)).find(a => a.answer);
  assert.equal(entry, undefined, 'a draft must NOT appear in the admin table before SUBMIT');

  // Now submit — the answer must appear.
  player.emit('submitFreeAnswer', { answer: 'ЧЕРНОВИК' });
  await sleep(300);

  snap = await refresh(admin);
  const final = Object.values(answersFor(snap, 0)).find(a => a.answer);
  assert.ok(final, 'the submitted answer appears in the admin table');
  assert.equal(final.answer, 'ЧЕРНОВИК');

  player.close();
  admin.close();
});

test('REVEAL goes straight to the next question (no LEADERBOARD state)', async () => {
  const admin = connect();
  assert.equal(await connected(admin), true);
  admin.emit('admin:hello');
  let snap = await waitFor(admin, 'admin:sync');
  assert.ok(snap, 'admin:sync arrives on loopback');

  await resetToLobby(admin);
  const pin = snap.pin;

  // Two questions so we can advance past the first.
  admin.emit('host:configureFreeAnswer', {
    rounds: [{ number: 1, questions: [
      { number: 1, type: 'normal' },
      { number: 2, type: 'normal' }
    ] }]
  });
  await sleep(200);

  const player = connect();
  await connected(player);
  player.emit('join', { pin, nickname: 'NEXT' });
  assert.ok(await waitFor(player, 'joined'), 'player joins');

  admin.emit('host:start');
  assert.ok(await waitFor(player, 'questionStart'), 'question 1 starts');

  // Walk the active phase to REVEAL: endRound → recording, endRound → finalize.
  admin.emit('host:endRound');
  await sleep(200);
  admin.emit('host:endRound');
  await sleep(200);

  snap = await refresh(admin);
  assert.equal(snap.state, 'REVEAL', 'after the active phase we land in REVEAL');

  // The operator presses the single REVEAL button → host:next → question 2.
  const nextStart = waitFor(player, 'questionStart');
  admin.emit('host:next');
  const q2 = await nextStart;
  assert.ok(q2, 'host:next starts the next question');
  assert.equal(q2.qNum, 2, 'we advanced to question 2, not a leaderboard');

  snap = await refresh(admin);
  assert.equal(snap.state, 'QUESTION_ACTIVE', 'the session is active on question 2');
  assert.equal(snap.qNum, 2, 'the admin agrees we are on question 2');

  player.close();
  admin.close();
});

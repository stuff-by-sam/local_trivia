'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');
const multer = require('multer');
const QRCode = require('qrcode');
const { Server } = require('socket.io');
const {
  requireAdmin,
  socketIsAdmin,
  reqIsAdmin,
  tokenEnabled
} = require('./auth');
const repo = require('./questions');
const { GameSession } = require('./gameSession');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const UPLOADS_DIR = path.join(__dirname, '..', 'uploads');

// Check for --free-answer flag to enable manual round configuration panel
const ENABLE_FREE_ANSWER = process.argv.includes('--free-answer') || process.argv.includes('-f');

fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// The address phones dial. Prefers the primary interface (en0 on macOS) and
// falls back to localhost when there's no LAN — the presenter QR then just
// won't be reachable from other devices.
function lanIp() {
  const candidates = Object.entries(os.networkInterfaces())
    .flatMap(([name, addrs]) => (addrs || []).map(a => ({ name, ...a })))
    .filter(a => a.family === 'IPv4' && !a.internal);

  const primary = candidates.find(a => a.name === 'en0');

  return (primary || candidates[0] || {}).address || 'localhost';
}

const JOIN_URL = `http://${lanIp()}:${PORT}`;

// Rendered once at boot and handed to every presenter that connects. It's
// SVG with its colours left to the presenter's stylesheet (`.qr-bg`, `.qr-fg`),
// so the code takes on the operator's accent with the rest of the screen.
let qrSvg = '';

QRCode.toString(JOIN_URL, { type: 'svg', margin: 1 })
  .then(svg => {
    qrSvg = svg
      .replace(
        /<path fill="#[0-9a-f]+"/i,
        '<path class="qr-bg"'
      )
      .replace(
        /<path stroke="#[0-9a-f]+"/i,
        '<path class="qr-fg"'
      );
  })
  .catch(() => {});

const app = express();

app.use(express.json({ limit: '2mb' }));

// Each screen goes out wearing the operator's accent, as <html data-accent>,
// which theme.js paints from <head>. So a phone that scans the QR code sees
// the room's colours on the join screen, before it's joined anything.
function sendScreen(res, screen) {
  fs.readFile(
    path.join(PUBLIC_DIR, screen, 'index.html'),
    'utf8',
    (err, html) => {
      if (err) {
        return res
          .status(500)
          .type('text/plain')
          .send('MISSING ' + screen.toUpperCase());
      }

      const { accent } = repo.getSettings();

      res.type('html').send(
        /^#[0-9a-f]{6}$/i.test(accent)
          ? html.replace(
              '<html',
              `<html data-accent="${accent}"`
            )
          : html
      );
    }
  );
}

app.get('/', (_req, res) => sendScreen(res, 'play'));
app.get('/play', (_req, res) => sendScreen(res, 'play'));
app.get('/present', (_req, res) => sendScreen(res, 'present'));

app.get('/admin', (req, res) => {
  if (!reqIsAdmin(req)) {
    return res
      .status(403)
      .type('text/plain')
      .send(
        'АДМИНКА ДОСТУПНА ТОЛЬКО НА КОМПЬЮТЕРЕ, ГДЕ ЗАПУЩЕН СЕРВЕР.\n\n' +
        'Откройте http://localhost:' +
        PORT +
        '/admin там, или задайте MARATHON_ADMIN_TOKEN\n' +
        'и добавьте ?k=<token> для управления с этого устройства.'
      );
  }

  sendScreen(res, 'admin');
});

app.get('/results', (_req, res) => sendScreen(res, 'results'));

app.use(express.static(PUBLIC_DIR));
app.use('/uploads', express.static(UPLOADS_DIR));

// ---- HTTP server and Socket.IO ----

const server = http.createServer(app);

// Fast disconnect detection: the user wants to see a player go offline as
// quickly as possible. Socket.IO's default heartbeat is 25s + 20s (~45s),
// which is far too slow for a party game. Tighten it so a dropped wifi
// connection surfaces in ~5-6 seconds. Players are NEVER kicked for this —
// the flag is purely cosmetic (see offline-detection-no-kick memory).
const io = new Server(server, {
  pingInterval: 3000,
  pingTimeout: 3000
});

// ---- game session, wired to Socket.IO through a small bus ----

let pushAdminSoon = null;
let pushResultsSoon = null;

function pushAdmins() {
  // Coalesce bursts into one sync per 150 ms.
  if (pushAdminSoon) return;

  pushAdminSoon = setTimeout(() => {
    pushAdminSoon = null;

    io
      .to('admins')
      .emit('admin:sync', session.adminSnapshot());
  }, 150);
}

function pushResults() {
  // Coalesce bursts into one sync per 150 ms.
  if (pushResultsSoon) return;

  pushResultsSoon = setTimeout(() => {
    pushResultsSoon = null;

    io
      .to('results')
      .emit('results:sync', session.resultsSnapshot());
  }, 150);
}

const bus = {
  playersChanged() {
    io
      .to('presenters')
      .emit(
        'playerList',
        session.presenterSnapshot().players
      );

    io
      .to('players')
      .emit('playerCount', {
        count: session.connected().length
      });

    pushAdmins();
    pushResults();
  },

  questionStart(payload) {
    io.emit('questionStart', payload);

    io
      .to('presenters')
      .emit(
        'answeredCount',
        session.answeredCount()
      );

    pushAdmins();
    pushResults();
  },

  answerAck(player, payload) {
    if (player.socketId) {
      io
        .to(player.socketId)
        .emit('answerAck', payload);
    }
  },

  answeredCount(payload) {
    io
      .to('presenters')
      .emit('answeredCount', payload);

    pushAdmins();
    pushResults();
  },

  freeAnswerPhase(payload) {
    io.emit('freeAnswerPhase', payload);
    pushAdmins();
    pushResults();
  },

  // Called when an answer draft or grading result changes.
  // pushAdmins() coalesces frequent updates into one sync per 150 ms.
  adminChanged() {
    pushAdmins();
    pushResults();
  },

  questionEnd(payload) {
    io.emit('questionEnd', payload);
    pushAdmins();
    pushResults();
  },

  personalResult(player, payload) {
    if (player.socketId) {
      io
        .to(player.socketId)
        .emit('personalResult', payload);
    }
  },

  personalRank(player, payload) {
    if (player.socketId) {
      io
        .to(player.socketId)
        .emit('personalRank', payload);
    }
  },

  gameOver(payload) {
    io.emit('gameOver', payload);
    pushAdmins();
    pushResults();
  },

  stateChange(state) {
    io.emit('stateChange', { state });
    pushAdmins();
    pushResults();
  },

  kicked(socketId) {
    io
      .to(socketId)
      .emit('kicked', {
        message: 'REMOVED BY OPERATOR'
      });

    const s = io.sockets.sockets.get(socketId);

    if (s) {
      s.leave('players');
    }
  }
};

const session = new GameSession({
  repo,
  bus,
  enableFreeAnswer: ENABLE_FREE_ANSWER
});

io.on('connection', socket => {
  /*
    Two hazards live on this boundary, both reachable by any phone on the wifi.

    1. Socket.IO does not catch exceptions thrown by a listener — they reach
       process level and kill the server. The session is held in memory, so a
       crash doesn't just drop one client, it ends the game and erases every
       score. One malformed emit must not be able to do that.

    2. `(data = {})` only defaults on `undefined`. A client emitting `null`
       (or a string, or a number) sails past it and the first property read
       throws. Coerce to an object instead of trusting the default.
  */

  const obj = v => (
    v &&
    typeof v === 'object' &&
    !Array.isArray(v)
      ? v
      : {}
  );

  const on = (event, handler) => {
    socket.on(event, (...args) => {
      try {
        handler(...args);
      } catch (err) {
        console.error(
          `[socket] ${event} from ${socket.id} failed:`,
          (err && err.message) || err
        );
      }
    });
  };

  // ---- presenter ----

  on('present:hello', () => {
    socket.join('presenters');

    const snap = session.presenterSnapshot();

    snap.joinUrl = JOIN_URL;
    snap.qrSvg = qrSvg;

    socket.emit('present:sync', snap);
  });

  // ---- results (public) ----

  on('results:hello', () => {
    socket.join('results');
    socket.emit('results:sync', session.resultsSnapshot());
  });

  // ---- admin ----

  on('admin:hello', () => {
    // admin:sync carries the PIN and every player's token, and joining this
    // room is what unlocks host:* below — so authorize before, not after.
    console.log('[admin:hello] socket.id:', socket.id, 'rooms:', [...socket.rooms], 'handshake.address:', socket.handshake.address);
    if (!socketIsAdmin(socket)) {
      console.log('[admin:hello] DENIED - socketIsAdmin returned false');
      return socket.emit('adminDenied', {
        message:
          'ADMIN IS RESTRICTED TO THE MACHINE RUNNING THE SERVER'
      });
    }
    console.log('[admin:hello] AUTHORIZED - joining admins room');

    socket.join('admins');
    console.log('[admin:hello] after join, rooms:', [...socket.rooms]);

    socket.emit(
      'admin:sync',
      session.adminSnapshot()
    );
  });

  // ---- player ----

  on('join', data => {
    data = obj(data);

    // With predefined teams, the client sends the PIN in the 'pin' field.
    // The session.join() method expects the PIN in the 'nickname' parameter
    // (for backward compatibility), so we pass data.pin as the second argument.
    const r = session.join(
      '', // pin parameter (ignored by session.join)
      data.pin, // The actual PIN from the client
      socket.id
    );

    if (r.error) {
      return socket.emit(
        'joinError',
        r.error
      );
    }

    socket.join('players');

    const p = r.player;

    socket.emit(
      'joined',
      Object.assign(
        {
          state: session.state
        },
        session.playerSnapshot(p)
      )
    );
  });

  on('resume', data => {
    data = obj(data);

    const p = session.resume(
      String(data.token || ''),
      socket.id
    );

    if (!p) {
      return socket.emit(
        'resumeFailed',
        {}
      );
    }

    socket.join('players');

    socket.emit(
      'resumed',
      session.playerSnapshot(p)
    );
  });

  // Update the player's draft without submitting or locking the answer.
  on('updateFreeAnswerDraft', data => {
    data = obj(data);

    const p = [...session.players.values()]
      .find(x => x.socketId === socket.id);

    if (!p) return;

    session.updateFreeAnswerDraft(
      p.token,
      data.answer
    );
  });

  // Free-answer submission.
  on('submitFreeAnswer', data => {
    data = obj(data);

    const p = [...session.players.values()]
      .find(x => x.socketId === socket.id);

    if (!p) return;

    session.submitFreeAnswer(
      p.token,
      data.answer
    );
  });

  // A player's device reports whether it has an internet connection.
  // The operator sees this as a purple flag; the player screen blocks input.
  on('player:network', data => {
    data = obj(data);

    session.setPlayerNetwork(
      socket.id,
      !!data.hasNetwork
    );
  });

  // Client heartbeat ping to track connection health / last ping time.
  on('player:ping', () => {
    session.updatePlayerPing(socket.id);
  });

  // ---- operator controls ----

  const asAdmin = fn => (...args) => {
    console.log('[asAdmin] check socket.id:', socket.id, 'rooms:', [...socket.rooms], 'has admins:', socket.rooms.has('admins'));
    if (socket.rooms.has('admins')) {
      fn(...args);
    } else {
      console.log('[asAdmin] DENIED - socket not in admins room');
    }
  };

  on(
    'host:freeAnswerPause',
    asAdmin(() => {
      session.pauseFreeAnswer();
    })
  );

  on(
    'host:freeAnswerResume',
    asAdmin(() => {
      session.resumeFreeAnswer();
    })
  );

  on(
    'host:configureFreeAnswer',
    asAdmin(data => {
      data = obj(data);

      const rounds = Array.isArray(data.rounds)
        ? data.rounds
        : [];

      if (!session.configureFreeAnswerGame(rounds)) {
        return;
      }

      pushAdmins();
    })
  );

  on(
    'host:clearFreeAnswer',
    asAdmin(() => {
      if (!session.clearFreeAnswerGame()) {
        return;
      }

      pushAdmins();
    })
  );

  // Manual grading of a free answer.
  on(
    'host:gradeFreeAnswer',
    asAdmin(data => {
      data = obj(data);

      const questionIndex = Number(
        data.questionIndex
      );

      const token = String(
        data.token || ''
      );

      if (
        !session.gradeFreeAnswer(
          questionIndex,
          token
        )
      ) {
        return;
      }

      pushAdmins();
    })
  );

  on(
    'host:start',
    asAdmin(() => {
      console.log('[host:start] socket.id:', socket.id, 'rooms:', [...socket.rooms]);
      session.start();
    })
  );

  on(
    'host:next',
    asAdmin(() => {
      session.next();
    })
  );

  // Operator picks the mode (normal / blitz / duplet) for the next question.
  on(
    'host:setMode',
    asAdmin(data => {
      data = obj(data);

      const type = String(data.type || '');

      if (!session.setPendingType(type)) {
        return;
      }

      pushAdmins();
    })
  );

  on(
    'host:skip',
    asAdmin(() => {
      session.skip();
    })
  );

  on(
    'host:restartQuestion',
    asAdmin(() => {
      session.restartCurrentQuestion();
    })
  );

  on(
    'host:endRound',
    asAdmin(() => {
      session.endRound();
    })
  );

  on(
    'host:end',
    asAdmin(() => {
      session.endGame();
    })
  );

  on(
    'host:newGame',
    asAdmin(() => {
      session.newGame();
    })
  );

  on(
    'host:kick',
    asAdmin(data => {
      data = obj(data);

      session.kick(
        String(data.token || '')
      );
    })
  );

  on('disconnect', () => {
    session.disconnectSocket(socket.id);
  });
});

// ---- REST API ----

app.use('/api', requireAdmin);

// Settings are still stored in the existing repository because they are
// shared by the player, presenter and admin screens.
app.get('/api/settings', (_req, res) => {
  res.json(repo.getSettings());
});

app.put('/api/settings', (req, res) => {
  const s = repo.saveSettings(
    req.body || {}
  );

  // Everything here is live-applied by the phone/presenter without a reload.
  io.emit('settingsChanged', {
    sound: s.sound,
    accent: s.accent,
    bankName: s.bankName,
    networkProtection: s.networkProtection
  });

  pushAdmins();

  res.json(s);
});

// ---- uploads ----

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOADS_DIR,

    filename: (_req, file, cb) => {
      const ext = {
        'image/png': '.png',
        'image/jpeg': '.jpg',
        'image/webp': '.webp',
        'image/gif': '.gif'
      }[file.mimetype] || '.img';

      cb(
        null,
        `q-${Date.now()}-${crypto
          .randomBytes(4)
          .toString('hex')}${ext}`
      );
    }
  }),

  limits: {
    fileSize: 5 * 1024 * 1024
  },

  fileFilter: (_req, file, cb) => {
    cb(
      null,
      /^image\/(png|jpe?g|webp|gif)$/.test(
        file.mimetype
      )
    );
  }
});

app.post(
  '/api/upload',
  upload.single('image'),
  (req, res) => {
    if (!req.file) {
      return res
        .status(400)
        .json({
          error:
            'PNG / JPG / WEBP / GIF ONLY (≤5MB)'
        });
    }

    res.json({
      path: `/uploads/${req.file.filename}`
    });
  }
);

// ---- error handler ----

// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  res.status(400).json({
    error:
      err.message || 'BAD REQUEST'
  });
});

// ---- boot ----

function printBanner() {
  console.log([
    '',
    '  ████ МАРАФОН ПО КВРМ — ЛОКАЛЬНЫЙ ЭФИР ████',
    '',
    `  ВХОД (телефоны)   ${JOIN_URL}`,
    `  ПРЕЗЕНТЕР (ТВ)    http://localhost:${PORT}/present`,
    `  АДМИН (вы)        http://localhost:${PORT}/admin` +
      (
        tokenEnabled()
          ? '  [токен тоже работает]'
          : '  [только с этого компьютера]'
      ),
    '',
    `  ПИН               ${session.pin}`
  ].join('\n'));

  QRCode.toString(
    JOIN_URL,
    {
      type: 'terminal',
      small: true
    },
    (err, qr) => {
      if (!err) {
        console.log(
          '\n' + qr.replace(/^/gm, '  ')
        );
      }

      console.log(
        '  Телефоны должны быть в той же Wi-Fi сети. ' +
        'Разрешите Node через файрвол при запросе.\n'
      );
    }
  );
}

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.error(
      `\n  Порт ${PORT} уже занят — МАРАФОН ПО КВРМ, возможно, уже запущен.`
    );

    console.error(
      `  Откройте http://localhost:${PORT}/present, или запустите на другом порту ` +
      `с PORT=3001 npm start\n`
    );

    process.exit(1);
  }

  throw err;
});

server.listen(
  PORT,
  '0.0.0.0',
  () => printBanner()
);
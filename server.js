'use strict';

const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const MIN_PLAYERS = 3;          // "more than two players" (game master included)
const MAX_PLAYERS = 20;
const MAX_ATTEMPTS = 3;
const WIN_POINTS = 10;
const DEFAULT_DURATION = 60;    // seconds
const MIN_DURATION = Number(process.env.MIN_DURATION) || 15;
const MAX_DURATION = 300;

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_req, res) => res.json({ ok: true, sessions: sessions.size }));

const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e4 });

/** code -> session */
const sessions = new Map();
/** socket.id -> session code */
const membership = new Map();

/* ---------------- validation helpers ---------------- */

const clean = (s) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '');
const norm = (s) => clean(s).toLowerCase();
const NAME_RE = /^[\p{L}\p{N} _.'-]+$/u;
const CODE_RE = /^[A-Z0-9]{6}$/;

class UserError extends Error {}

function text(value, { label, min, max, pattern }) {
  if (typeof value !== 'string') throw new UserError(`${label} is required.`);
  const s = clean(value);
  if (s.length < min) throw new UserError(min === 1 ? `${label} is required.` : `${label} must be at least ${min} characters.`);
  if (s.length > max) throw new UserError(`${label} must be at most ${max} characters.`);
  if (pattern && !pattern.test(s)) throw new UserError(`${label} contains invalid characters.`);
  return s;
}

function genCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = Array.from({ length: 6 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  } while (sessions.has(code));
  return code;
}

/* ---------------- session helpers ---------------- */

function publicState(s) {
  return {
    code: s.code,
    status: s.status,
    round: s.round,
    masterId: s.masterId,
    hasQuestion: Boolean(s.question),
    question: s.status === 'in_progress' ? s.question : null,
    endsAt: s.endsAt,
    serverNow: Date.now(),
    minPlayers: MIN_PLAYERS,
    maxAttempts: MAX_ATTEMPTS,
    players: s.order.map((id) => {
      const p = s.players.get(id);
      return { id, name: p.name, score: p.score, attemptsLeft: MAX_ATTEMPTS - p.attempts, isMaster: id === s.masterId };
    }),
  };
}

const broadcast = (s) => io.to(s.code).emit('state', publicState(s));
const system = (s, msg) => io.to(s.code).emit('message', { type: 'system', text: msg, ts: Date.now() });

function getSession(socket) {
  const code = membership.get(socket.id);
  const s = code && sessions.get(code);
  if (!s) throw new UserError('You are not in a game session.');
  return s;
}

function guessers(s) {
  return s.order.filter((id) => id !== s.masterId).map((id) => s.players.get(id));
}

function nextMasterAfter(s, currentId) {
  const idx = s.order.indexOf(currentId);
  if (idx === -1) return s.order[0];
  return s.order[(idx + 1) % s.order.length];
}

function endRound(s, { winner = null, reason, nextMasterId } = {}) {
  clearTimeout(s.timer);
  s.timer = null;

  if (winner) winner.score += WIN_POINTS;

  io.to(s.code).emit('round:ended', {
    reason, // correct | timeout | exhausted | master_left | no_players
    round: s.round,
    question: s.question,
    answer: s.answer,
    winnerId: winner ? winner.id : null,
    winnerName: winner ? winner.name : null,
    points: winner ? WIN_POINTS : 0,
  });

  // Reset for the next round & rotate game master
  s.status = 'waiting';
  s.question = null;
  s.answer = null;
  s.endsAt = null;
  for (const p of s.players.values()) p.attempts = 0;

  const prev = s.masterId;
  s.masterId = nextMasterId || nextMasterAfter(s, prev);
  const m = s.players.get(s.masterId);
  if (m) system(s, `${m.name} is now the game master and will set the next question.`);
  broadcast(s);
}

function maybeEndIfExhausted(s) {
  if (s.status !== 'in_progress') return;
  const g = guessers(s);
  if (g.length === 0) return endRound(s, { reason: 'no_players' });
  if (g.every((p) => p.attempts >= MAX_ATTEMPTS)) endRound(s, { reason: 'exhausted' });
}

function leave(socket) {
  const code = membership.get(socket.id);
  membership.delete(socket.id);
  const s = code && sessions.get(code);
  socket.leave(code);
  if (!s) return;

  const p = s.players.get(socket.id);
  const wasMaster = s.masterId === socket.id;
  const idx = s.order.indexOf(socket.id);
  s.players.delete(socket.id);
  s.order = s.order.filter((id) => id !== socket.id);

  if (s.players.size === 0) {
    clearTimeout(s.timer);
    sessions.delete(code);
    return;
  }

  system(s, `${p ? p.name : 'A player'} left the session.`);

  if (wasMaster) {
    const newMaster = s.order[idx % s.order.length];
    if (s.status === 'in_progress') {
      endRound(s, { reason: 'master_left', nextMasterId: newMaster });
      return;
    }
    s.masterId = newMaster;
    s.question = null;
    s.answer = null;
    system(s, `${s.players.get(newMaster).name} is now the game master.`);
  } else {
    maybeEndIfExhausted(s);
  }
  broadcast(s);
}

/* ---------------- socket handlers ---------------- */

io.on('connection', (socket) => {
  const on = (event, fn) =>
    socket.on(event, (data, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      try {
        const result = fn(data && typeof data === 'object' ? data : {});
        reply({ ok: true, ...(result || {}) });
      } catch (err) {
        if (!(err instanceof UserError)) console.error(err);
        reply({ ok: false, error: err instanceof UserError ? err.message : 'Something went wrong.' });
      }
    });

  on('session:create', ({ name }) => {
    if (membership.has(socket.id)) throw new UserError('Leave your current session first.');
    name = text(name, { label: 'Name', min: 2, max: 20, pattern: NAME_RE });

    const code = genCode();
    const s = {
      code,
      status: 'waiting',
      round: 0,
      masterId: socket.id,
      question: null,
      answer: null,
      duration: DEFAULT_DURATION,
      endsAt: null,
      timer: null,
      players: new Map([[socket.id, { id: socket.id, name, score: 0, attempts: 0 }]]),
      order: [socket.id],
    };
    sessions.set(code, s);
    membership.set(socket.id, code);
    socket.join(code);
    system(s, `${name} created the session and is the game master. Share code ${code} to invite friends.`);
    broadcast(s);
    return { code, id: socket.id };
  });

  on('session:join', ({ code, name }) => {
    if (membership.has(socket.id)) throw new UserError('Leave your current session first.');
    name = text(name, { label: 'Name', min: 2, max: 20, pattern: NAME_RE });
    code = clean(typeof code === 'string' ? code : '').toUpperCase();
    if (!CODE_RE.test(code)) throw new UserError('Session code must be 6 letters/numbers.');

    const s = sessions.get(code);
    if (!s) throw new UserError('Session not found.');
    if (s.status === 'in_progress') throw new UserError('A round is in progress. Try again when it ends.');
    if (s.players.size >= MAX_PLAYERS) throw new UserError(`Session is full (max ${MAX_PLAYERS}).`);
    for (const p of s.players.values()) {
      if (norm(p.name) === norm(name)) throw new UserError('That name is taken in this session.');
    }

    s.players.set(socket.id, { id: socket.id, name, score: 0, attempts: 0 });
    s.order.push(socket.id);
    membership.set(socket.id, code);
    socket.join(code);
    system(s, `${name} joined.`);
    broadcast(s);
    return { code, id: socket.id };
  });

  on('question:set', ({ question, answer, duration }) => {
    const s = getSession(socket);
    if (s.masterId !== socket.id) throw new UserError('Only the game master can set the question.');
    if (s.status !== 'waiting') throw new UserError('You cannot change the question during a round.');

    question = text(question, { label: 'Question', min: 5, max: 200 });
    answer = text(answer, { label: 'Answer', min: 1, max: 50 });
    if (norm(question).includes(norm(answer))) throw new UserError('The question must not contain the answer.');

    let d = DEFAULT_DURATION;
    if (duration !== undefined && duration !== null && duration !== '') {
      d = Number(duration);
      if (!Number.isInteger(d) || d < MIN_DURATION || d > MAX_DURATION) {
        throw new UserError(`Duration must be a whole number between ${MIN_DURATION} and ${MAX_DURATION} seconds.`);
      }
    }

    s.question = question;
    s.answer = answer;
    s.duration = d;
    system(s, 'The game master has set a question. Waiting for the game master to start…');
    broadcast(s);
    return { question, answer, duration: d };
  });

  on('game:start', () => {
    const s = getSession(socket);
    if (s.masterId !== socket.id) throw new UserError('Only the game master can start the game.');
    if (s.status !== 'waiting') throw new UserError('A round is already in progress.');
    if (!s.question) throw new UserError('Set a question and answer first.');
    if (s.players.size < MIN_PLAYERS) {
      throw new UserError(`You need at least ${MIN_PLAYERS} players (including you) to start. Currently ${s.players.size}.`);
    }

    s.status = 'in_progress';
    s.round += 1;
    for (const p of s.players.values()) p.attempts = 0;
    s.endsAt = Date.now() + s.duration * 1000;
    s.timer = setTimeout(() => {
      if (s.status === 'in_progress' && sessions.has(s.code)) endRound(s, { reason: 'timeout' });
    }, s.duration * 1000);

    system(s, `Round ${s.round} started! You have ${s.duration}s and ${MAX_ATTEMPTS} attempts each.`);
    broadcast(s);
  });

  on('guess:submit', ({ guess }) => {
    const s = getSession(socket);
    if (s.status !== 'in_progress') throw new UserError('No round is in progress.');
    if (s.masterId === socket.id) throw new UserError('The game master cannot guess.');
    if (Date.now() > s.endsAt) throw new UserError("Time's up.");

    const p = s.players.get(socket.id);
    if (p.attempts >= MAX_ATTEMPTS) throw new UserError('You have used all your attempts.');
    guess = text(guess, { label: 'Guess', min: 1, max: 50 });

    p.attempts += 1;
    if (norm(guess) === norm(s.answer)) {
      endRound(s, { winner: p, reason: 'correct' });
      return { correct: true };
    }

    const left = MAX_ATTEMPTS - p.attempts;
    io.to(s.code).emit('message', {
      type: 'guess', fromId: p.id, from: p.name, text: guess, correct: false, attemptsLeft: left, ts: Date.now(),
    });
    broadcast(s);
    maybeEndIfExhausted(s);
    return { correct: false, attemptsLeft: left };
  });

  on('chat:send', ({ text: msg }) => {
    const s = getSession(socket);
    msg = text(msg, { label: 'Message', min: 1, max: 300 });
    if (s.status === 'in_progress') {
      if (s.masterId !== socket.id) throw new UserError('During a round your messages are sent as guesses.');
      if (norm(msg).includes(norm(s.answer))) throw new UserError("Nice try — you can't reveal the answer.");
    }
    const p = s.players.get(socket.id);
    io.to(s.code).emit('message', { type: 'chat', fromId: p.id, from: p.name, text: msg, ts: Date.now() });
  });

  on('session:leave', () => {
    if (!membership.has(socket.id)) throw new UserError('You are not in a session.');
    leave(socket);
  });

  socket.on('disconnect', () => leave(socket));
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`Guessing game running on http://localhost:${PORT}`));
}

module.exports = { server, sessions };

const assert = require('assert');
const { io: Client } = require('socket.io-client');
const { server, sessions } = require('../server');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const call = (c, ev, d) => new Promise((r) => c.emit(ev, d, r));

(async () => {
  await new Promise((r) => server.listen(0, r));
  const url = `http://localhost:${server.address().port}`;
  const mk = () => new Promise((r) => { const c = Client(url, { forceNew: true }); c.on('connect', () => r(c)); });
  const [a, b, c, d] = await Promise.all([mk(), mk(), mk(), mk()]);
  const ended = []; b.on('round:ended', (e) => ended.push(e));
  let lastState; a.on('state', (s) => (lastState = s));

  // validation
  assert.equal((await call(a, 'session:create', { name: '' })).ok, false);
  assert.equal((await call(a, 'session:create', { name: '<script>' })).ok, false);
  const { code } = await call(a, 'session:create', { name: 'Nora' });
  assert.equal((await call(b, 'session:join', { code: 'XXXXXX', name: 'Ade' })).ok, false);
  assert.equal((await call(b, 'session:join', { code, name: 'nora' })).ok, false, 'dup name');
  assert.ok((await call(b, 'session:join', { code, name: 'Ade' })).ok);

  // start rules
  assert.equal((await call(b, 'question:set', { question: 'Capital of Nigeria?', answer: 'Abuja' })).ok, false, 'non-GM set');
  assert.equal((await call(a, 'question:set', { question: 'Is Abuja the capital?', answer: 'abuja' })).ok, false, 'answer in q');
  assert.equal((await call(a, 'question:set', { question: 'Capital of Nigeria?', answer: 'Abuja', duration: 500 })).ok, false, 'bad duration');
  assert.ok((await call(a, 'question:set', { question: 'Capital of Nigeria?', answer: 'Abuja' })).ok);
  assert.equal((await call(a, 'game:start')).ok, false, 'needs 3 players');
  await call(c, 'session:join', { code, name: 'Bola' });
  assert.equal((await call(b, 'game:start')).ok, false, 'non-GM start');
  assert.ok((await call(a, 'game:start')).ok);
  await wait(50);
  assert.equal(lastState.status, 'in_progress');
  assert.equal(lastState.question, 'Capital of Nigeria?');
  assert.ok(!('answer' in lastState), 'answer not leaked');

  // in-progress rules
  assert.equal((await call(d, 'session:join', { code, name: 'Late' })).ok, false, 'no join mid-game');
  assert.equal((await call(a, 'guess:submit', { guess: 'Abuja' })).ok, false, 'GM cannot guess');
  assert.equal((await call(a, 'chat:send', { text: 'its abuja lol' })).ok, false, 'GM cannot leak');
  for (const g of ['Lagos', 'Kano', 'Ibadan']) assert.equal((await call(b, 'guess:submit', { guess: g })).correct, false);
  assert.equal((await call(b, 'guess:submit', { guess: 'Abuja' })).ok, false, '3 attempts max');
  assert.ok((await call(c, 'guess:submit', { guess: '  abuja ' })).correct);
  await wait(50);
  assert.equal(ended[0].winnerName, 'Bola'); assert.equal(ended[0].answer, 'Abuja');
  assert.equal(lastState.players.find((p) => p.name === 'Bola').score, 10);
  assert.equal(lastState.status, 'waiting');
  assert.equal(lastState.masterId, b.id, 'GM rotated to next player');
  assert.equal((await call(c, 'guess:submit', { guess: 'x' })).ok, false, 'no guessing after end');

  // timeout round: no winner, no points, answer revealed
  assert.ok((await call(d, 'session:join', { code, name: 'Late' })).ok, 'can join between rounds');
  assert.ok((await call(b, 'question:set', { question: 'Largest planet?', answer: 'Jupiter', duration: 1 })).ok);
  assert.ok((await call(b, 'game:start')).ok);
  await call(c, 'guess:submit', { guess: 'Mars' });
  await wait(1300);
  assert.equal(ended[1].reason, 'timeout'); assert.equal(ended[1].winnerId, null); assert.equal(ended[1].answer, 'Jupiter');
  assert.equal(lastState.players.find((p) => p.name === 'Bola').score, 10, 'no points on timeout');
  assert.equal(lastState.masterId, c.id, 'GM rotated again');

  // GM leaves mid-round -> no winner, new GM
  assert.ok((await call(c, 'question:set', { question: 'Opposite of hot?', answer: 'cold', duration: 30 })).ok);
  assert.ok((await call(c, 'game:start')).ok);
  c.disconnect(); await wait(100);
  assert.equal(ended[2].reason, 'master_left');
  assert.equal(lastState.status, 'waiting');
  assert.equal(lastState.players.length, 3);

  // session deleted when all leave
  for (const x of [a, b, d]) x.disconnect();
  await wait(100);
  assert.equal(sessions.size, 0, 'session deleted');
  console.log('ALL TESTS PASSED'); process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

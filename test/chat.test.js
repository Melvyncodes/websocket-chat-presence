import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { createChat } from '../src/server.js';
import { memoryStores, persistentStores } from '../src/stores.js';

async function start(stores = memoryStores()) {
  const app = createChat(stores);
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  return { ...app, url: `http://127.0.0.1:${app.server.address().port}` };
}

async function client(app, origin = app.url) {
  const ws = new WebSocket(app.url.replace('http:', 'ws:') + '/ws', { origin });
  const inbox = [];
  let wake;
  ws.on('message', (data) => {
    inbox.push(JSON.parse(data.toString()));
    wake?.();
  });
  await once(ws, 'open');
  return {
    ws,
    send: (event) => ws.send(JSON.stringify(event)),
    async next(predicate, timeout = 2500) {
      const deadline = Date.now() + timeout;
      while (true) {
        const index = inbox.findIndex(predicate);
        if (index >= 0) return inbox.splice(index, 1)[0];
        const remaining = deadline - Date.now();
        assert.ok(remaining > 0, `Expected event. Received ${JSON.stringify(inbox)}`);
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, remaining);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        wake = undefined;
      }
    },
  };
}

async function join(app, name, room = 'general') {
  const peer = await client(app);
  peer.send({ type: 'join', name, room });
  const initial = await peer.next((event) => event.type === 'joined');
  return { ...peer, initial };
}

test('serves the interface and rejects foreign WebSocket origins', async (t) => {
  const app = await start();
  t.after(app.close);
  const page = await fetch(app.url);
  assert.match(await page.text(), /Relay Chat/);
  assert.equal(page.status, 200);
  const script = await fetch(app.url + '/app.js');
  assert.match(script.headers.get('content-type'), /javascript/);
  await script.text();
  assert.deepEqual(await fetch(app.url + '/healthz').then((response) => response.json()), { status: 'ok' });
  await assert.rejects(client(app, 'https://foreign.example'), /403/);
});

test('validates the name and room before admitting a connection', async (t) => {
  const app = await start();
  t.after(app.close);
  for (const joinEvent of [{ name: '<guest>', room: 'general' }, { name: 'Ada', room: 'missing' }]) {
    const peer = await client(app);
    const closed = once(peer.ws, 'close');
    peer.send({ type: 'join', ...joinEvent });
    assert.equal((await closed)[0], 1008);
  }
});

test('reports guests online and removes them when they disconnect', async (t) => {
  const app = await start();
  t.after(app.close);
  const ada = await join(app, 'Ada');
  const ben = await join(app, 'Ben');
  const present = await ada.next((event) => event.type === 'presence' && event.members.length === 2);
  assert.deepEqual(present.members.map((member) => member.name), ['Ada', 'Ben']);
  ben.ws.close();
  const left = await ada.next((event) => event.type === 'presence' && event.members.length === 1);
  assert.deepEqual(left.members, [ada.initial.self]);
});

test('tracks two guests with the same display name independently', async (t) => {
  const app = await start();
  t.after(app.close);
  const first = await join(app, 'Ada');
  const second = await join(app, 'Ada');
  const present = await first.next((event) => event.type === 'presence' && event.members.length === 2);
  assert.deepEqual(new Set(present.members.map((member) => member.id)),
    new Set([first.initial.self.id, second.initial.self.id]));
  second.ws.close();
  const left = await first.next((event) => event.type === 'presence' && event.members.length === 1);
  assert.deepEqual(left.members, [first.initial.self]);
});

test('broadcasts typing and clears it when a message is sent', async (t) => {
  const app = await start();
  t.after(app.close);
  const ada = await join(app, 'Ada');
  const ben = await join(app, 'Ben');
  ada.send({ type: 'typing', active: true });
  const active = await ben.next((event) => event.type === 'typing' && event.active);
  assert.deepEqual(active.member, ada.initial.self);
  ada.send({ type: 'message', text: '  Hello, Ben!  ' });
  const received = await ben.next((event) => event.type === 'message');
  assert.equal(received.message.text, 'Hello, Ben!');
  assert.equal(received.message.author, 'Ada');
  assert.equal(received.senderId, ada.initial.self.id);
  await ben.next((event) => event.type === 'typing' && !event.active);
  const echoed = await ada.next((event) => event.type === 'message');
  assert.deepEqual(echoed.message, received.message);
});

test('expires an abandoned typing indicator', async (t) => {
  const app = await start();
  t.after(app.close);
  const ada = await join(app, 'Ada');
  const ben = await join(app, 'Ben');
  ada.send({ type: 'typing', active: true });
  await ben.next((event) => event.type === 'typing' && event.active);
  const expired = await ben.next((event) => event.type === 'typing' && !event.active, 6000);
  assert.equal(expired.member.id, ada.initial.self.id);
});

test('confirms a retried message without storing or broadcasting it twice', async (t) => {
  const app = await start();
  t.after(app.close);
  const ada = await join(app, 'Ada');
  const ben = await join(app, 'Ben');
  const first = { type: 'message', id: randomUUID(), text: 'One send' };
  ada.send(first);
  assert.equal((await ada.next((event) => event.type === 'accepted')).id, first.id);
  assert.equal((await ben.next((event) => event.type === 'message')).message.id, first.id);
  ada.ws.close();
  const reconnected = await join(app, 'Ada');
  reconnected.send(first);
  assert.equal((await reconnected.next((event) => event.type === 'accepted')).id, first.id);
  const marker = { type: 'message', id: randomUUID(), text: 'Next send' };
  reconnected.send(marker);
  assert.equal((await ben.next((event) => event.type === 'message')).message.id, marker.id);
  const newcomer = await join(app, 'Lin');
  assert.deepEqual(newcomer.initial.history.map((message) => message.id), [first.id, marker.id]);
});

test('rejects invalid messages and loads ordered history only for the requested room', async (t) => {
  const app = await start();
  t.after(app.close);
  const ada = await join(app, 'Ada');
  const ben = await join(app, 'Ben', 'build-log');
  ada.ws.send('{');
  assert.match((await ada.next((event) => event.type === 'error')).message, /JSON/);
  for (const text of [' ', 'x'.repeat(1001)]) {
    ada.send({ type: 'message', text });
    assert.match((await ada.next((event) => event.type === 'error')).message, /1,000/);
  }
  for (const text of ['One', 'Two']) {
    ada.send({ type: 'message', text });
    await ada.next((event) => event.type === 'message');
  }
  ben.send({ type: 'message', text: 'Build only' });
  await ben.next((event) => event.type === 'message');
  const general = await join(app, 'Grace');
  const buildLog = await join(app, 'Lin', 'build-log');
  assert.deepEqual(general.initial.history.map((message) => message.text), ['One', 'Two']);
  assert.deepEqual(buildLog.initial.history.map((message) => message.text), ['Build only']);
  assert.deepEqual(buildLog.initial.members.map((member) => member.name).sort(), ['Ben', 'Lin']);
});

test('keeps the most recent 50 messages in demo mode', async () => {
  const stores = memoryStores();
  for (let index = 0; index < 55; index++) await stores.save({ id: String(index), room: 'general', index });
  const history = await stores.history('general');
  assert.equal(history.length, 50);
  assert.equal(history[0].index, 5);
  assert.equal(history.at(-1).index, 54);
});

const { TEST_DATABASE_URL, TEST_REDIS_URL } = process.env;
test('PostgreSQL retains messages between servers and Redis tracks the roster', {
  skip: !TEST_DATABASE_URL || !TEST_REDIS_URL,
}, async (t) => {
  const app = await start(await persistentStores(TEST_DATABASE_URL, TEST_REDIS_URL));
  const messageText = randomUUID();
  const messageId = randomUUID();
  let observed;
  try {
    const ada = await join(app, 'Ada', 'off-topic');
    const ben = await join(app, 'Ben', 'off-topic');
    const present = await ada.next((event) => event.type === 'presence'
      && event.members.some((member) => member.id === ben.initial.self.id));
    assert.ok(present.members.some((member) => member.id === ada.initial.self.id));
    ada.send({ type: 'message', id: messageId, text: messageText });
    observed = await ben.next((event) => event.type === 'message');
    ben.ws.close();
    await ada.next((event) => event.type === 'presence'
      && !event.members.some((member) => member.id === ben.initial.self.id));
  } finally {
    await app.close();
  }
  const restarted = await start(await persistentStores(TEST_DATABASE_URL, TEST_REDIS_URL));
  t.after(restarted.close);
  const guest = await join(restarted, 'Ada', 'off-topic');
  assert.deepEqual(guest.initial.history.find((message) => message.text === messageText), observed.message);
  assert.deepEqual(guest.initial.members, [guest.initial.self]);
  guest.send({ type: 'message', id: messageId, text: messageText });
  assert.equal((await guest.next((event) => event.type === 'accepted')).id, messageId);
  const archive = await join(restarted, 'Grace', 'off-topic');
  assert.equal(archive.initial.history.filter((message) => message.id === messageId).length, 1);
});

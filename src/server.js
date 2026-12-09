import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';

export const rooms = ['general', 'build-log', 'off-topic'];
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
]);
const assetRoot = new URL('../public/', import.meta.url);
const messageIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function createChat(stores, { origin, heartbeatMs = 15_000 } = {}) {
  const channels = new Map(rooms.map((name) => [name, {
    name, peers: new Set(), queue: Promise.resolve(), roster: '',
  }]));
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 8192 });
  const server = createServer(async (request, response) => {
    const asset = assets.get(request.url);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy',
      "default-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'self'");
    if (request.method === 'GET' && request.url === '/healthz') {
      response.setHeader('Content-Type', 'application/json');
      return response.end('{"status":"ok"}');
    }
    if (!asset || !['GET', 'HEAD'].includes(request.method)) {
      response.writeHead(404).end('Not found');
      return;
    }
    try {
      const content = await readFile(new URL(asset[0], assetRoot));
      response.writeHead(200, { 'Content-Type': `${asset[1]}; charset=utf-8` });
      response.end(request.method === 'HEAD' ? undefined : content);
    } catch (error) {
      console.error('Static response:', error.message);
      response.writeHead(500).end('Unable to serve this page');
    }
  });

  function send(peer, event) {
    if (peer.readyState !== WebSocket.OPEN) return;
    if (peer.bufferedAmount > 256 * 1024) {
      peer.terminate();
      return;
    }
    peer.send(JSON.stringify(event));
  }

  function broadcast(channel, event) {
    for (const peer of channel.peers) send(peer, event);
  }

  function enqueue(channel, operation, onError = () => {}) {
    channel.queue = channel.queue.then(operation).catch((error) => {
      console.error('Chat operation:', error.message);
      onError();
    });
  }

  function publishPresence(channel, members) {
    members.sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
    const roster = JSON.stringify(members);
    if (roster !== channel.roster) {
      channel.roster = roster;
      broadcast(channel, { type: 'presence', members });
    }
  }

  async function updatePresence(channel, departed) {
    const members = await stores.presence(channel.name, [...channel.peers].map((peer) => peer.member), departed);
    publishPresence(channel, members);
  }

  function setTyping(channel, peer, active) {
    clearTimeout(peer.typingTimer);
    if (active) peer.typingTimer = setTimeout(() => setTyping(channel, peer, false), 4000);
    if (peer.typing === active) return;
    peer.typing = active;
    broadcast(channel, { type: 'typing', member: peer.member, active });
  }

  server.on('upgrade', (request, socket, head) => {
    const expectedOrigin = origin ?? `http://${request.headers.host}`;
    if (request.url !== '/ws' || request.headers.origin !== expectedOrigin) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    if (sockets.clients.size >= 200) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
    sockets.handleUpgrade(request, socket, head, (peer) => sockets.emit('connection', peer));
  });

  sockets.on('connection', (peer) => {
    let channel;
    let ready = false;
    let eventTimes = [];
    const joinTimer = setTimeout(() => peer.close(1008, 'Join timeout'), 5000);
    const reportError = (id) => send(peer, { type: 'error', id, message: 'Chat storage is temporarily unavailable.' });
    peer.alive = true;
    peer.typing = false;
    peer.on('pong', () => { peer.alive = true; });
    peer.on('error', () => peer.terminate());
    peer.on('close', () => {
      clearTimeout(joinTimer);
      if (!channel) return;
      enqueue(channel, async () => {
        if (!channel.peers.delete(peer)) return;
        setTyping(channel, peer, false);
        await updatePresence(channel, peer.member);
      });
    });

    peer.on('message', (data, binary) => {
      const now = Date.now();
      eventTimes = eventTimes.filter((time) => now - time < 5000);
      if (eventTimes.length >= 20) {
        peer.close(1008, 'Too many events');
        return;
      }
      eventTimes.push(now);
      let event;
      try {
        if (!binary) event = JSON.parse(data.toString());
      } catch {
        // Malformed payloads use the same response as other invalid events.
      }
      if (!event || typeof event !== 'object') {
        send(peer, { type: 'error', message: 'Expected a JSON event.' });
        return;
      }

      if (!channel) {
        const name = typeof event.name === 'string' ? event.name.trim() : '';
        if (event.type !== 'join' || !channels.has(event.room)
          || !/^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,23}$/u.test(name)) {
          peer.close(1008, 'Invalid room or display name');
          return;
        }
        clearTimeout(joinTimer);
        peer.member = { id: randomUUID(), name };
        channel = channels.get(event.room);
        enqueue(channel, async () => {
          const history = await stores.history(channel.name);
          if (peer.readyState !== WebSocket.OPEN) return;
          // The same queue orders the history snapshot and subsequent room messages.
          const members = await stores.presence(channel.name, [...channel.peers, peer].map((client) => client.member));
          if (peer.readyState !== WebSocket.OPEN) {
            await updatePresence(channel, peer.member);
            return;
          }
          send(peer, { type: 'joined', self: peer.member, history, members,
            typing: [...channel.peers].filter((client) => client.typing).map((client) => client.member) });
          ready = true;
          channel.peers.add(peer);
          publishPresence(channel, members);
        }, () => {
          reportError();
          if (!ready) peer.close(1011, 'Unable to join');
        });
        return;
      }

      if (!ready || peer.readyState !== WebSocket.OPEN) return;
      if (event.type === 'typing' && typeof event.active === 'boolean') {
        setTyping(channel, peer, event.active);
        return;
      }
      const text = typeof event.text === 'string' ? event.text.trim() : '';
      if (event.type !== 'message' || !text || text.length > 1000) {
        send(peer, { type: 'error', message: 'Send a message between 1 and 1,000 characters.' });
        return;
      }
      if (event.id !== undefined && (typeof event.id !== 'string' || !messageIdPattern.test(event.id))) {
        send(peer, { type: 'error', message: 'Expected a version 4 UUID for the message ID.' });
        return;
      }
      const id = event.id?.toLowerCase() ?? randomUUID();
      enqueue(channel, async () => {
        const message = {
          id, room: channel.name, author: peer.member.name, text,
          createdAt: new Date().toISOString(),
        };
        const inserted = await stores.save(message);
        setTyping(channel, peer, false);
        if (inserted) broadcast(channel, { type: 'message', message, senderId: peer.member.id });
        send(peer, { type: 'accepted', id });
      }, () => reportError(id));
    });
  });

  const heartbeat = setInterval(() => {
    for (const peer of sockets.clients) {
      if (!peer.alive) {
        peer.terminate();
      } else if (peer.readyState === WebSocket.OPEN) {
        peer.alive = false;
        peer.ping();
      }
    }
    for (const channel of channels.values()) {
      if (channel.peers.size) enqueue(channel, () => updatePresence(channel));
    }
  }, heartbeatMs);
  heartbeat.unref();

  return {
    server,
    async close() {
      clearInterval(heartbeat);
      for (const peer of sockets.clients) peer.terminate();
      await Promise.all([
        new Promise((resolve) => server.close(resolve)),
        new Promise((resolve) => sockets.close(resolve)),
      ]);
      await Promise.all([...channels.values()].map((channel) => channel.queue));
      await stores.close();
    },
  };
}

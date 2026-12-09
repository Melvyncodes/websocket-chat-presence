import { createClient } from 'redis';
import pg from 'pg';

const historyLimit = 50;
const leaseMs = 45_000;

export function memoryStores() {
  const messages = new Map();
  const ids = new Set();
  return {
    async history(room) {
      return messages.get(room) ?? [];
    },
    async save(message) {
      if (ids.has(message.id)) return false;
      const history = [...(messages.get(message.room) ?? [])];
      if (history.length === historyLimit) ids.delete(history.shift().id);
      history.push(message);
      ids.add(message.id);
      messages.set(message.room, history);
      return true;
    },
    async presence(_room, members) {
      return members;
    },
    async close() {},
  };
}

export async function persistentStores(databaseUrl, redisUrl) {
  const database = new pg.Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 5000 });
  const redis = createClient({
    url: redisUrl,
    disableOfflineQueue: true,
    socket: { connectTimeout: 5000, reconnectStrategy: (attempt) => attempt < 3 ? 250 : false },
  });
  database.on('error', (error) => console.error('PostgreSQL:', error.message));
  redis.on('error', (error) => console.error('Redis:', error.message));

  try {
    await database.query(`
      CREATE TABLE IF NOT EXISTS chat_messages (
        sequence BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        id UUID NOT NULL UNIQUE,
        room TEXT NOT NULL,
        author TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL
      );
      CREATE INDEX IF NOT EXISTS chat_messages_room_sequence
        ON chat_messages (room, sequence DESC);
    `);
    await redis.connect();
  } catch (error) {
    if (redis.isOpen) redis.destroy();
    await database.end();
    throw error;
  }

  return {
    async history(room) {
      const { rows } = await database.query(
        `SELECT id, room, author, body AS text, created_at AS "createdAt"
         FROM chat_messages WHERE room = $1 ORDER BY sequence DESC LIMIT $2`,
        [room, historyLimit],
      );
      return rows.reverse().map((message) => ({ ...message, createdAt: message.createdAt.toISOString() }));
    },
    async save(message) {
      const { rowCount } = await database.query(
        `INSERT INTO chat_messages (id, room, author, body, created_at)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING`,
        [message.id, message.room, message.author, message.text, message.createdAt],
      );
      return rowCount === 1;
    },
    async presence(room, members, departed) {
      const key = `websocket-chat:presence:${room}`;
      const now = Date.now();
      const transaction = redis.multi().zRemRangeByScore(key, 0, now);
      if (departed) transaction.zRem(key, JSON.stringify(departed));
      if (members.length) {
        transaction.zAdd(key, members.map((member) => ({
          score: now + leaseMs,
          value: JSON.stringify(member),
        })));
        transaction.pExpire(key, leaseMs);
      }
      transaction.zRange(key, 0, -1);
      const results = await transaction.exec();
      return results.at(-1).map((member) => JSON.parse(member));
    },
    async close() {
      if (redis.isOpen) redis.destroy();
      await database.end();
    },
  };
}

import { createChat } from './server.js';
import { memoryStores, persistentStores } from './stores.js';

const { DATABASE_URL, REDIS_URL, APP_ORIGIN, HOST = '127.0.0.1', PORT = '3000' } = process.env;
if (Boolean(DATABASE_URL) !== Boolean(REDIS_URL)) {
  throw new Error('Set both DATABASE_URL and REDIS_URL for persistent mode.');
}

const stores = DATABASE_URL ? await persistentStores(DATABASE_URL, REDIS_URL) : memoryStores();
const app = createChat(stores, { origin: APP_ORIGIN });
app.server.listen(Number(PORT), HOST, () => {
  console.log(`Chat listening on ${HOST}:${PORT} (${DATABASE_URL ? 'PostgreSQL + Redis' : 'memory demo'})`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    app.close().catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  });
}

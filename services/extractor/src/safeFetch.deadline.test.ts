import http from 'node:http';

import { safeFetch } from './safeFetch';

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') resolve(addr.port);
      else reject(new Error('no port'));
    });
  });
}

describe('safeFetch absolute deadline', () => {
  it('fails a trickling header inside the total timeout', async () => {
    const timers = new Set<ReturnType<typeof setInterval>>();
    const server = http.createServer();
    server.on('connection', (socket) => {
      const timer = setInterval(() => {
        if (!socket.destroyed) socket.write('X');
      }, 300);
      timers.add(timer);
      socket.on('close', () => {
        clearInterval(timer);
        timers.delete(timer);
      });
      socket.write('HTTP/1.1 200 OK\r\nX-A: ');
    });
    const port = await listen(server);
    const started = Date.now();
    try {
      const result = await safeFetch(`http://trickle.test:${port}/`, {
        lookup: async () => ['127.0.0.1'],
        timeoutMs: 1000,
        testHooks: {
          allowNonPublicAddress: (address) => address === '127.0.0.1',
          allowPort: (value) => value === port,
        },
      });
      expect(Date.now() - started).toBeLessThan(1500);
      expect(result).toMatchObject({ ok: false, code: 'timeout' });
    } finally {
      for (const timer of timers) clearInterval(timer);
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 10000);
});

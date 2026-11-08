import * as http from 'node:http';

import { handleExtractorRequest } from './handler';

export function createExtractorServer(): http.Server {
  return http.createServer((req, res) => {
    void handleExtractorRequest(req, res);
  });
}

/** Listen only when the dev runner calls this. Importing the module does not bind a port. */
export function startServer(port = Number(process.env.PORT ?? 8787)): http.Server {
  const server = createExtractorServer();
  server.listen(port);
  return server;
}

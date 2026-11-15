import * as http from 'node:http';

import { handleExtractorRequest } from './handler';

/** Whole request (headers and body) from the client. The handler also caps the body read at 5 s. */
export const SERVER_REQUEST_TIMEOUT_MS = 15_000;
const SERVER_HEADERS_TIMEOUT_MS = 10_000;

export function createExtractorServer(): http.Server {
  return http.createServer(
    { requestTimeout: SERVER_REQUEST_TIMEOUT_MS, headersTimeout: SERVER_HEADERS_TIMEOUT_MS },
    (req, res) => {
      void handleExtractorRequest(req, res);
    },
  );
}

/** Listen only when the dev runner calls this. Importing the module does not bind a port. */
export function startServer(port = Number(process.env.PORT ?? 8787)): http.Server {
  const server = createExtractorServer();
  server.listen(port);
  return server;
}

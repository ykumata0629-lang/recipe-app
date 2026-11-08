import type { IncomingMessage, ServerResponse } from 'node:http';

import { handleExtractorRequest } from '../src/handler';

/** Vercel Node function. No @vercel types. The service is not deployed. */
export default function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  return handleExtractorRequest(req, res);
}

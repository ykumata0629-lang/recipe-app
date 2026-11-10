import type { IncomingMessage, ServerResponse } from 'node:http';

import { handleExtractorRequest } from '../../src/handler';

/** Vercel Node function for GET /api/video-analyze/status. Types are node:http. No @vercel types. */
export default function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  return handleExtractorRequest(req, res);
}

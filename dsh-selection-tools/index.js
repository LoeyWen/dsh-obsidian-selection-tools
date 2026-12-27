/**
 * Host half of the "selected text tools" bundle.
 *
 * It owns one HTTP route under the GUI origin so the browser half can turn a
 * text selection into audio with Microsoft Edge's read-aloud service. The
 * browser never talks to Microsoft directly: the service requires headers a
 * page cannot set, and the keys stay on this side.
 */
import { synthesize } from './edge-tts.js';

export const name = 'selection-tools';
export const inject = ['webServer'];

const ROUTE = '/selection-tools';
const MAX_TEXT_LENGTH = 1500;
const MAX_BODY_BYTES = 64 * 1024;
const CACHE_LIMIT = 24;
const DEFAULT_RATE = '+0%';

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, 'request body is too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * Register the audio route.
 * @param ctx - Host plugin context; it must expose `webServer`.
 * @param config - optional `voice`, `rate`, `pitch` and `volume` overrides.
 */
export function apply(ctx, config = {}) {
  const cache = new Map();
  const rate = typeof config.rate === 'string' && config.rate !== '' ? config.rate : DEFAULT_RATE;
  const defaults = {
    voice: typeof config.voice === 'string' && config.voice !== '' ? config.voice : undefined,
    rate,
    pitch: typeof config.pitch === 'string' && config.pitch !== '' ? config.pitch : undefined,
    volume: typeof config.volume === 'string' && config.volume !== '' ? config.volume : undefined,
  };

  async function handler(req, res) {
    try {
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (pathname === `${ROUTE}/health`) {
        send(res, 200, { ok: true });
        return;
      }
      if (pathname !== `${ROUTE}/tts`) {
        send(res, 404, { error: 'not found' });
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { Allow: 'POST', 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'use POST' }));
        return;
      }
      const raw = await readBody(req);
      let options;
      try {
        options = raw === '' ? {} : JSON.parse(raw);
      } catch {
        throw new HttpError(400, 'request body is not JSON');
      }
      if (typeof options !== 'object' || options === null) throw new HttpError(400, 'request body is not an object');
      const text = typeof options.text === 'string' ? options.text.trim() : '';
      if (text === '') throw new HttpError(400, 'text is empty');
      if (text.length > MAX_TEXT_LENGTH) throw new HttpError(413, `text is longer than ${MAX_TEXT_LENGTH} characters`);

      const request = {
        text,
        voice: defaults.voice,
        rate: typeof options.rate === 'string' && options.rate !== '' ? options.rate : defaults.rate,
        pitch: defaults.pitch,
        volume: defaults.volume,
      };
      const key = JSON.stringify(request);
      let audio = cache.get(key);
      if (audio === undefined) {
        audio = await synthesize(request);
        cache.set(key, audio);
        if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
      }
      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Content-Length': String(audio.length),
        'Cache-Control': 'no-store',
      });
      res.end(audio);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 502;
      const message = error instanceof Error ? error.message : 'synthesis failed';
      if (status === 502) ctx.logger?.warn?.(`selection-tools: ${message}`);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      send(res, status, { error: message });
    }
  }

  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: ROUTE, handler }), 'selection-tools: audio route');
}

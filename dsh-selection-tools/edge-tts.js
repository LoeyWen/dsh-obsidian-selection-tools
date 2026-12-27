/**
 * Minimal Edge "read aloud" websocket client.
 *
 * Deliberately dependency free: DSH plugins ship as plain JavaScript, and the
 * platform WebSocket cannot carry the handshake headers the service requires,
 * so the RFC 6455 client is written over `node:tls` here.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import tls from 'node:tls';

import {
  SEC_MS_GEC_VERSION, TRUSTED_CLIENT_TOKEN, USER_AGENT, generateSecMsGec,
} from './drm.js';

const ENDPOINT = 'speech.platform.bing.com';
const OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';
const DEFAULT_VOICES = { cjk: 'zh-CN-XiaoxiaoNeural', latin: 'en-US-EmmaMultilingualNeural' };
const CONNECT_TIMEOUT_MS = 20000;

/** Clock skew learned from a rejected handshake, in seconds. */
let clockSkewSeconds = 0;

/** Escape the five XML entities so user text cannot leave its prosody element. */
function escapeXml(text) {
  return text
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&apos;');
}

function buildSsml({ text, voice, lang, rate, pitch, volume }) {
  return `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${lang}'>`
    + `<voice name='${voice}'><prosody pitch='${pitch}' rate='${rate}' volume='${volume}'>`
    + `${escapeXml(text)}</prosody></voice></speak>`;
}

function dateString() {
  return new Date().toUTCString().replace('GMT', 'GMT+0000 (Coordinated Universal Time)');
}

/** Frame one client-to-server websocket message (always masked). */
function clientFrame(opcode, payload) {
  const mask = randomBytes(4);
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  const masked = Buffer.alloc(length);
  for (let index = 0; index < length; index += 1) masked[index] = payload[index] ^ mask[index % 4];
  return Buffer.concat([header, mask, masked]);
}

function pickVoice(text, configured) {
  if (configured) return configured;
  return /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/u.test(text)
    ? DEFAULT_VOICES.cjk
    : DEFAULT_VOICES.latin;
}

function voiceLang(voice) {
  const match = /^([a-z]{2,3}-[A-Z]{2})-/u.exec(voice);
  return match === null ? 'en-US' : match[1];
}

/**
 * Synthesize one line of text.
 * @param options - text plus optional voice, rate, pitch and volume.
 * @returns the MP3 bytes.
 */
export function synthesize(options) {
  const text = String(options.text ?? '').replace(/\s+/gu, ' ').trim();
  if (text === '') return Promise.reject(new Error('text is empty'));
  const voice = pickVoice(text, options.voice);
  const ssml = buildSsml({
    text,
    voice,
    lang: voiceLang(voice),
    rate: options.rate ?? '+0%',
    pitch: options.pitch ?? '+0Hz',
    volume: options.volume ?? '+0%',
  });
  return connect(ssml).catch((error) => {
    if (error.accepted) return connect(ssml);
    throw error;
  });
}

function connect(ssml) {
  return new Promise((resolve, reject) => {
    const connectionId = randomUUID().replaceAll('-', '');
    const gec = generateSecMsGec(Date.now() / 1000 + clockSkewSeconds);
    const path = '/consumer/speech/synthesize/readaloud/edge/v1'
      + `?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}`
      + `&ConnectionId=${connectionId}`
      + `&Sec-MS-GEC=${gec}`
      + `&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`;
    const headers = {
      Host: ENDPOINT,
      Upgrade: 'websocket',
      Connection: 'Upgrade',
      'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      'Sec-WebSocket-Version': '13',
      Pragma: 'no-cache',
      'Cache-Control': 'no-cache',
      Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
      'User-Agent': USER_AGENT,
      'Accept-Encoding': 'gzip, deflate, br, zstd',
      'Accept-Language': 'en-US,en;q=0.9',
      Cookie: `muid=${randomBytes(16).toString('hex').toUpperCase()};`,
    };

    const socket = tls.connect({ host: ENDPOINT, port: 443, servername: ENDPOINT });
    const chunks = [];
    let pending = Buffer.alloc(0);
    let ready = false;
    let settled = false;
    let turnDone = false;

    const timer = setTimeout(() => fail(new Error('edge tts timed out')), CONNECT_TIMEOUT_MS);
    timer.unref?.();

    function close() {
      try {
        socket.destroy();
      } catch {
        /* already gone */
      }
    }

    function finish() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const audio = Buffer.concat(chunks);
      close();
      if (audio.length === 0) reject(new Error('edge tts returned no audio'));
      else resolve(audio);
    }

    function fail(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      close();
      reject(error);
    }

    function onText(payload) {
      const message = payload.toString('utf8');
      if (message.includes('Path:turn.end')) {
        turnDone = true;
        finish();
      }
    }

    function onBinary(payload) {
      if (payload.length < 2) return;
      const headerLength = payload.readUInt16BE(0);
      if (payload.length < 2 + headerLength) return;
      const header = payload.subarray(2, 2 + headerLength).toString('latin1');
      if (!header.includes('Path:audio')) return;
      chunks.push(Buffer.from(payload.subarray(2 + headerLength)));
    }

    function drain() {
      while (pending.length >= 2) {
        const fin = (pending[0] & 0x80) !== 0;
        const opcode = pending[0] & 0x0f;
        const masked = (pending[1] & 0x80) !== 0;
        let length = pending[1] & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (pending.length < 4) return;
          length = pending.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (pending.length < 10) return;
          length = Number(pending.readBigUInt64BE(2));
          offset = 10;
        }
        const mask = masked ? pending.subarray(offset, offset + 4) : null;
        if (masked) offset += 4;
        if (pending.length < offset + length) return;
        const payload = Buffer.from(pending.subarray(offset, offset + length));
        if (mask !== null) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
        pending = pending.subarray(offset + length);
        if (opcode === 0x8) {
          if (!turnDone) fail(new Error('edge tts closed the connection'));
          return;
        }
        if (opcode === 0x9) {
          socket.write(clientFrame(0xa, payload));
          continue;
        }
        if (opcode === 0xa) continue;
        if (opcode === 0x1) onText(payload);
        else if (opcode === 0x2) onBinary(payload);
        void fin;
      }
    }

    socket.once('secureConnect', () => {
      const request = [`GET ${path} HTTP/1.1`, ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`)]
        .join('\r\n') + '\r\n\r\n';
      socket.write(request);
    });

    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      if (!ready) {
        const end = pending.indexOf('\r\n\r\n');
        if (end < 0) return;
        const head = pending.subarray(0, end).toString('latin1');
        pending = pending.subarray(end + 4);
        const status = Number(head.split(' ')[1]);
        if (status !== 101) {
          const date = /\r\nDate: ([^\r\n]+)/u.exec(head)?.[1];
          const parsed = date === undefined ? Number.NaN : Date.parse(date);
          if (status === 403 && Number.isFinite(parsed)) {
            clockSkewSeconds += parsed / 1000 - Date.now() / 1000;
            const retryable = new Error(`edge tts rejected the handshake (${status})`);
            retryable.accepted = true;
            fail(retryable);
            return;
          }
          fail(new Error(`edge tts handshake failed (${status})`));
          return;
        }
        ready = true;
        send();
      }
      drain();
    });

    socket.on('error', (error) => fail(error));
    socket.on('close', () => {
      if (!turnDone) fail(new Error('edge tts connection closed early'));
    });

    function send() {
      const config = 'X-Timestamp:' + dateString() + '\r\n'
        + 'Content-Type:application/json; charset=utf-8\r\n'
        + 'Path:speech.config\r\n\r\n'
        + '{"context":{"synthesis":{"audio":{"metadataoptions":'
        + '{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},'
        + `"outputFormat":"${OUTPUT_FORMAT}"}}}}\r\n`;
      socket.write(clientFrame(0x1, Buffer.from(config, 'utf8')));
      const requestId = randomUUID().replaceAll('-', '');
      const message = `X-RequestId:${requestId}\r\n`
        + 'Content-Type:application/ssml+xml\r\n'
        + `X-Timestamp:${dateString()}\r\n`
        + 'Path:ssml\r\n\r\n'
        + ssml;
      socket.write(clientFrame(0x1, Buffer.from(message, 'utf8')));
    }
  });
}

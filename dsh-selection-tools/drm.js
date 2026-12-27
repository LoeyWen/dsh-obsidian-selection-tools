/**
 * Microsoft Edge "read aloud" request signing.
 *
 * The service rejects a websocket connection unless the query carries a
 * `Sec-MS-GEC` token derived from the current 5-minute window. Version 2 of the
 * token combines a bespoke CS64 digest with a bespoke SHA-256 variant, both of
 * which are reproduced here so the plugin needs no runtime dependency.
 *
 * The tables come from the edge-tts project; the digest below is checked
 * against its vectors.
 */
import {
  CS_COEFF_A, CS_COEFF_B, SHA_ADJ, SHA_INITIAL, SHA_ROUND, SHA_SCHEDULE, SHA_STATE,
  SIGMA0_ADJ, SIGMA1_ADJ,
} from './tables.js';

export const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
export const CHROMIUM_FULL_VERSION = '143.0.3650.75';
export const SEC_MS_GEC_VERSION = `2-${CHROMIUM_FULL_VERSION}`;
export const USER_AGENT = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROMIUM_FULL_VERSION.split('.')[0]}.0.0.0 Safari/537.36 Edg/${CHROMIUM_FULL_VERSION.split('.')[0]}.0.0.0`;

const MASK = 0xFFFFFFFF;
const mul = (a, b) => Math.imul(a, b) >>> 0;
const rotr = (value, count) => ((value >>> count) | (value << (32 - count))) >>> 0;
const rol16 = (value) => (((value & MASK) << 16) | ((value & MASK) >>> 16)) >>> 0;
const sigma0 = (v) => ((v >>> 7) ^ (v << 25) ^ (v >>> 18) ^ (v << 14) ^ (v >>> 3)) >>> 0;
const sigma1 = (v) => ((v >>> 17) ^ (v << 15) ^ (v >>> 19) ^ (v << 13) ^ (v >>> 10)) >>> 0;

const BLOCK_CONSTANTS = [...SHA_ROUND.slice(0, 14), SHA_ADJ, ...SHA_ROUND.slice(15)];

function compress(state, words, firstRound = 0) {
  let [a, b, c, d, e, f, g, h] = state;
  const constants = firstRound === 14 ? BLOCK_CONSTANTS : SHA_ROUND;
  for (let index = firstRound; index < 64; index += 1) {
    const sum1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
    const choose = g ^ (e & (f ^ g));
    const t1 = (h + sum1 + choose + constants[index] + words[index]) >>> 0;
    const sum0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
    const t2 = (sum0 + ((a & b) | (c & (a | b)))) >>> 0;
    h = g;
    g = f;
    f = e;
    e = (d + t1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) >>> 0;
  }
  return [a, b, c, d, e, f, g, h];
}

function expandSchedule(words, firstWord = 16) {
  for (let index = firstWord; index < 64; index += 1) {
    const x = words[index - 2];
    const y = words[index - 15];
    const s1 = ((x >>> 17) ^ (x << 15) ^ (x >>> 19) ^ (x << 13) ^ (x >>> 10)) >>> 0;
    const s0 = ((y >>> 7) ^ (y << 25) ^ (y >>> 18) ^ (y << 14) ^ (y >>> 3)) >>> 0;
    words.push((s1 + words[index - 7] + s0 + words[index - 16]) >>> 0);
  }
}

/** Precomputed first-block state for the 7 leading bytes of the token salt. */
function initialise(prefix) {
  const words = [...new Array(14).fill(0)];
  words.push(((prefix[0] << 16) | (prefix[1] << 8) | prefix[2]) >>> 0);
  words.push(((prefix[3] << 24) | (prefix[4] << 16) | (prefix[5] << 8) | prefix[6]) >>> 0);
  for (let index = 16; index < 30; index += 1) {
    let value = SHA_SCHEDULE[index - 16];
    if (index === 16) value += (sigma1(words[index - 2]) ^ SIGMA1_ADJ) >>> 0;
    else value += sigma1(words[index - 2]);
    if (index - 7 >= 14) value += words[index - 7];
    if (index - 15 >= 14) {
      value += index === 29 ? (sigma0(words[index - 15]) ^ SIGMA0_ADJ) >>> 0 : sigma0(words[index - 15]);
    }
    words.push(value >>> 0);
  }
  words.push(
    (sigma1(words[28]) + words[23] + sigma0(words[15]) + words[14] + SHA_ADJ - SHA_ROUND[14]) >>> 0,
  );
  expandSchedule(words, 31);
  const mixed = compress(SHA_STATE, words, 14);
  return SHA_INITIAL.map((value, index) => (value + mixed[index]) >>> 0);
}

function pad(data) {
  const bitLength = 57 + data.length;
  const filler = Buffer.alloc((((55 - bitLength) % 64) + 64) % 64);
  const length = Buffer.alloc(8);
  length.writeUInt32BE(Math.floor((bitLength * 8) / 0x100000000), 0);
  length.writeUInt32BE((bitLength * 8) >>> 0, 4);
  return Buffer.concat([data.subarray(7), Buffer.from([0x80]), filler, length]);
}

/** The Edge SHA-256 variant: standard rounds seeded by a fixed prefix state. */
function digest(data) {
  if (data.length < 7) throw new Error('token salt is too short');
  const padded = pad(data);
  let state = initialise(data);
  for (let offset = 0; offset < padded.length; offset += 64) {
    const words = [];
    for (let index = 0; index < 16; index += 1) words.push(padded.readUInt32BE(offset + index * 4));
    expandSchedule(words);
    const mixed = compress(state, words);
    state = state.map((value, index) => (value + mixed[index]) >>> 0);
  }
  const out = Buffer.alloc(32);
  state.forEach((value, index) => out.writeUInt32BE(value, index * 4));
  return out;
}

function wordsLittleEndian(data) {
  const padded = Buffer.concat([data, Buffer.alloc((4 - (data.length % 4)) % 4)]);
  const words = [];
  for (let index = 0; index < padded.length; index += 4) words.push(padded.readUInt32LE(index));
  if (words.length > 0 && words.length % 2 === 1) words.push(0);
  return words;
}

function cs64(data, salt) {
  const keyA = (salt.readUInt32LE(0) | 1) >>> 0;
  const keyB = (salt.readUInt32LE(4) | 1) >>> 0;
  const factors = [mul(keyA, 0x82893933), mul(keyB, 0x82893933)];
  const terms = CS_COEFF_A.map((coefficient, index) => mul(coefficient, factors[index % 2]));
  const offsets = CS_COEFF_B.slice();
  const words = wordsLittleEndian(Buffer.concat([Buffer.from([0]), data]));
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    let term = mul(word, index % 2 === 0 ? keyA : keyB);
    let offset = mul(rol16(word), index % 2 === 0 ? 0xEF0569FB : 0xC31713DB);
    if (index === 0) {
      term = (term + mul(0xF2F90B1A, factors[0])) >>> 0;
      offset = (offset + 0x0B1A0000) >>> 0;
    }
    terms.push(term);
    offsets.push(offset);
  }
  let swapAcc = 0;
  let swapLast = 0;
  let state = 0;
  let acc = 0;
  for (let index = 0; index < terms.length; index += 2) {
    const x = terms[index];
    const y = terms[index + 1];
    let t = rol16((offsets[index] + x) >>> 0);
    let q = mul(t, 0x76F50F34);
    swapAcc = (swapAcc + ((mul(rol16(q), 0xC3EFEA97) + q) >>> 0)) >>> 0;
    t = rol16((offsets[index + 1] + y) >>> 0);
    q = mul(t, 0x1881CE3C);
    swapLast = (mul(rol16(q), 0x35BD1EC9) + q) >>> 0;
    swapAcc = (swapAcc + swapLast) >>> 0;
    state = (mul(state, keyA) + x) >>> 0;
    state = mul(rol16(state), 0xCF98B111);
    state = mul(rol16(state), 0x87085B9F);
    state = mul(rol16(state), 0x12CEB96D);
    state = mul(rol16(state), 0x257E1D83);
    acc = (acc + state) >>> 0;
    t = (mul(state, keyB) + y) >>> 0;
    t = mul(rol16(t), 0xA27416F5);
    t = mul(rol16(t), 0xD38396FF);
    state = mul(rol16(mul(rol16(t), 0x7C932B89)), 0xBFA49F69);
    acc = (acc + state) >>> 0;
  }
  return [(swapLast ^ state) >>> 0, (swapAcc ^ acc) >>> 0];
}

/**
 * Sign one request.
 * @param unixSeconds - clock override for tests; omit for the current time.
 * @returns the `<16 hex>-<64 hex>` token the edge service expects.
 */
export function generateSecMsGec(unixSeconds) {
  let ticks = unixSeconds ?? Date.now() / 1000;
  ticks += 11644473600;
  ticks -= ticks % 300;
  ticks *= 1e9 / 100;
  const data = Buffer.from(`${Math.round(ticks)}${TRUSTED_CLIENT_TOKEN}`, 'ascii');
  const salt = digest(data);
  const [first, second] = cs64(data, salt);
  const head = Buffer.alloc(8);
  head.writeUInt32LE(first, 0);
  head.writeUInt32LE(second, 4);
  return `${head.toString('hex').toUpperCase()}-${salt.toString('hex').toUpperCase()}`;
}

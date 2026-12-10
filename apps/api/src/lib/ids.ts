// ULID: 10 chars of millisecond time, then 16 chars of randomness, Crockford base32.
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const TIME_LEN = 10;
const RANDOM_LEN = 16;

export function newId(now: number = Date.now()): string {
  let time = "";
  let t = now;
  for (let i = 0; i < TIME_LEN; i++) {
    time = ALPHABET[t % 32] + time;
    t = Math.floor(t / 32);
  }

  const bytes = new Uint8Array(RANDOM_LEN);
  crypto.getRandomValues(bytes);
  let random = "";
  for (const byte of bytes) {
    random += ALPHABET[byte % 32];
  }
  return time + random;
}

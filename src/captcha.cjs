'use strict';

function secureRandomInt(maxExclusive) {
  if (!Number.isSafeInteger(maxExclusive) || maxExclusive <= 0 || maxExclusive > 4294967296) {
    throw new RangeError('maxExclusive must be an integer between 1 and 2^32');
  }
  const crypto = globalThis.crypto;
  if (!crypto || typeof crypto.getRandomValues !== 'function') {
    throw new Error('Web Crypto is unavailable');
  }
  const range = 4294967296;
  const limit = Math.floor(range / maxExclusive) * maxExclusive;
  const value = new Uint32Array(1);
  do {
    crypto.getRandomValues(value);
  } while (value[0] >= limit);
  return value[0] % maxExclusive;
}

function createArithmeticChallenge(randomInt = secureRandomInt) {
  const left = randomInt(20) + 1;
  const right = randomInt(20) + 1;
  return { prompt: `${left} + ${right} = ?`, answer: left + right };
}

module.exports = { createArithmeticChallenge, secureRandomInt };

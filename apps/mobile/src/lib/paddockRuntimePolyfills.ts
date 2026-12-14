import * as ExpoCrypto from "expo-crypto";

interface WebCryptoRandom {
  getRandomValues?: typeof ExpoCrypto.getRandomValues;
  randomUUID?: typeof ExpoCrypto.randomUUID;
}

// The Paddock client SDK needs Web Crypto randomness (`crypto.randomUUID` for idempotency keys,
// `crypto.getRandomValues` for ids), which Hermes does not provide.
const host = globalThis as { crypto?: WebCryptoRandom };
const webCrypto: WebCryptoRandom = host.crypto ?? {};
webCrypto.getRandomValues ??= ExpoCrypto.getRandomValues;
webCrypto.randomUUID ??= ExpoCrypto.randomUUID;
if (host.crypto === undefined) {
  Object.defineProperty(globalThis, "crypto", { value: webCrypto, configurable: true });
}

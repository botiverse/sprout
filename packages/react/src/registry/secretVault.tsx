/**
 * Trusted-native secret vault context & WebCrypto P-256 ECDH-ES + AES-256-GCM sealer.
 * Plaintext secrets live strictly in host memory and never cross into QuickJS.
 */
import { createContext, useContext, useMemo } from "react";
import type { ReactNode } from "react";
import { SAFE_SECRET_NAME_RE } from "../constants.js";

export interface SealedSecretEnvelope {
  readonly alg: "ECDH-ES+A256GCM";
  readonly crv: "P-256";
  readonly epk: JsonWebKey;
  readonly iv: string;
  readonly ciphertext: string;
  readonly name: string;
}

export interface SecretFieldMeta {
  readonly name: string;
  readonly filled: boolean;
  readonly lengthClass: "empty" | "short" | "ready";
}

export interface SproutSecretVault {
  /** Registers a live plaintext reader strictly inside host memory; returns unregister fn. */
  registerField(name: string, reader: () => string, clear: () => void): () => void;
  /** Returns non-secret status metadata for a field (never returns plaintext). */
  getFieldMeta(name: string): SecretFieldMeta;
  /** Lists all mounted trusted secret field names in this vault. */
  listFieldNames(): readonly string[];
  /** Reads plaintext strictly inside trusted host submission code (never expose to QuickJS). */
  readSecretForHost(name: string): string | null;
  /** Clears a mounted secret input's DOM/memory value (e.g. after successful sealed submit). */
  clearSecret(name: string): void;
  /** Encrypts the mounted field's plaintext to a recipient P-256 public JWK via WebCrypto. */
  sealSecret(name: string, recipientPublicKeyJwk: JsonWebKey): Promise<SealedSecretEnvelope>;
}

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function bytesToBase64Url(bytes: Uint8Array): string {
  if (typeof btoa === "function") {
    let bin = "";
    for (let i = 0; i < bytes.length; i++) {
      bin += String.fromCharCode(bytes[i]!);
    }
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const n = (a << 16) | (b << 8) | c;
    out += B64_ALPHABET[(n >> 18) & 63]!;
    out += B64_ALPHABET[(n >> 12) & 63]!;
    if (i + 1 < bytes.length) out += B64_ALPHABET[(n >> 6) & 63]!;
    if (i + 2 < bytes.length) out += B64_ALPHABET[n & 63]!;
  }
  return out.replace(/\+/g, "-").replace(/\//g, "_");
}

/**
 * Encrypts a UTF-8 secret to a recipient NIST P-256 public JWK using WebCrypto
 * ephemeral ECDH + HKDF-SHA256 + AES-256-GCM. Never exposes plaintext to guest sandboxes.
 */
export async function sealSecretP256Jwe(
  name: string,
  plaintext: string,
  recipientPublicKeyJwk: JsonWebKey,
): Promise<SealedSecretEnvelope> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("WebCrypto SubtleCrypto is unavailable in this environment.");
  }
  const recipientKey = await subtle.importKey(
    "jwk",
    recipientPublicKeyJwk,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ephemeral = await subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const sharedBits = await subtle.deriveBits(
    { name: "ECDH", public: recipientKey },
    ephemeral.privateKey,
    256,
  );
  const hkdfKey = await subtle.importKey("raw", sharedBits, "HKDF", false, ["deriveKey"]);
  const enc = new TextEncoder();
  const aesKey = await subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(32),
      info: enc.encode(`sprout:secret:v1:${name}`),
    },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const ciphertext = new Uint8Array(
    await subtle.encrypt({ name: "AES-GCM", iv }, aesKey, enc.encode(plaintext)),
  );
  const epk = await subtle.exportKey("jwk", ephemeral.publicKey);
  return {
    alg: "ECDH-ES+A256GCM",
    crv: "P-256",
    epk: { kty: epk.kty, crv: epk.crv, x: epk.x, y: epk.y },
    iv: bytesToBase64Url(iv),
    ciphertext: bytesToBase64Url(ciphertext),
    name,
  };
}

export function createSproutSecretVault(): SproutSecretVault {
  const fields = new Map<string, { reader: () => string; clear: () => void }>();
  return {
    registerField(name, reader, clear) {
      if (!SAFE_SECRET_NAME_RE.test(name)) {
        return () => {};
      }
      const record = { reader, clear };
      fields.set(name, record);
      return () => {
        if (fields.get(name) === record) {
          fields.delete(name);
        }
      };
    },
    getFieldMeta(name) {
      const rec = fields.get(name);
      if (!rec) return { name, filled: false, lengthClass: "empty" };
      const val = rec.reader();
      return {
        name,
        filled: val.length > 0,
        lengthClass: val.length === 0 ? "empty" : val.length < 8 ? "short" : "ready",
      };
    },
    listFieldNames() {
      return [...fields.keys()];
    },
    readSecretForHost(name) {
      const rec = fields.get(name);
      return rec ? rec.reader() : null;
    },
    clearSecret(name) {
      fields.get(name)?.clear();
    },
    async sealSecret(name, recipientPublicKeyJwk) {
      const rec = fields.get(name);
      if (!rec) {
        throw new Error(`Secret field "${name}" is not mounted.`);
      }
      return sealSecretP256Jwe(name, rec.reader(), recipientPublicKeyJwk);
    },
  };
}

const SproutSecretVaultContext = createContext<SproutSecretVault | null>(null);

export interface SproutSecretVaultProviderProps {
  readonly vault?: SproutSecretVault;
  readonly children?: ReactNode;
}

export function SproutSecretVaultProvider({
  vault,
  children,
}: SproutSecretVaultProviderProps): ReactNode {
  const internalVault = useMemo(() => vault ?? createSproutSecretVault(), [vault]);
  return (
    <SproutSecretVaultContext.Provider value={internalVault}>
      {children}
    </SproutSecretVaultContext.Provider>
  );
}

export function useSproutSecretVault(): SproutSecretVault | null {
  return useContext(SproutSecretVaultContext);
}

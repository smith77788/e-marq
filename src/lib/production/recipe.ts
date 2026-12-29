/**
 * Encrypts a production recipe for exactly one workshop (WebCrypto only, so it
 * runs on Workers, in Node and in the workshop's own agent).
 *
 * ECDH P-256 with a one-time sender key, HKDF-SHA256, AES-256-GCM. The job and
 * node ids are authenticated, so a recipe cannot be replayed for another job.
 * The database stores only the sealed form; the private key never leaves the
 * workshop.
 */
import { z } from "zod";
import { NodePublicKeySchema, type NodePublicKey } from "./schemas";

const base64 = z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/);
export const SealedRecipeSchema = z
  .object({
    v: z.literal(1),
    alg: z.literal("ECDH-P256+HKDF-SHA256+A256GCM+gzip"),
    epk: NodePublicKeySchema,
    iv: base64,
    data: base64,
  })
  .strict();
export type SealedRecipe = z.infer<typeof SealedRecipeSchema>;

/** What the workshop gets after opening the envelope. No customer or order data. */
export type Recipe = {
  jobId: string;
  designHash: string;
  material: string;
  gcode: string;
  coverDxf: string;
  expected: {
    lengthMm: number;
    widthMm: number;
    maxThicknessMm: number;
    grams: number;
    minutes: number;
  };
};

const text = new TextEncoder();
const CURVE = { name: "ECDH", namedCurve: "P-256" } as const;

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
const fromBase64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function pipe(
  bytes: Uint8Array<ArrayBuffer>,
  through: CompressionStream | DecompressionStream,
) {
  return new Uint8Array(
    await new Response(new Blob([bytes]).stream().pipeThrough(through)).arrayBuffer(),
  );
}

async function contentKey(privateKey: CryptoKey, publicKey: CryptoKey, context: string) {
  const shared = await crypto.subtle.deriveBits(
    { name: "ECDH", public: publicKey },
    privateKey,
    256,
  );
  const hkdf = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(32),
      info: text.encode(`marq-recipe-v1|${context}`),
    },
    hkdf,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

const importPublic = (jwk: NodePublicKey) => crypto.subtle.importKey("jwk", jwk, CURVE, false, []);

/** Throws when the key is not a valid point on the curve. */
export async function assertUsablePublicKey(jwk: NodePublicKey): Promise<void> {
  await importPublic(jwk);
}

export async function sealRecipe(
  recipe: Recipe,
  nodeId: string,
  nodeKey: NodePublicKey,
): Promise<SealedRecipe> {
  const context = `${recipe.jobId}|${nodeId}`;
  const sender = await crypto.subtle.generateKey(CURVE, true, ["deriveBits"]);
  const key = await contentKey(sender.privateKey, await importPublic(nodeKey), context);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const packed = await pipe(text.encode(JSON.stringify(recipe)), new CompressionStream("gzip"));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: text.encode(context) },
    key,
    packed,
  );
  const { kty, crv, x, y } = await crypto.subtle.exportKey("jwk", sender.publicKey);
  return {
    v: 1,
    alg: "ECDH-P256+HKDF-SHA256+A256GCM+gzip",
    epk: NodePublicKeySchema.parse({ kty, crv, x, y }),
    iv: toBase64(iv),
    data: toBase64(new Uint8Array(data)),
  };
}

/** Reference implementation for the workshop side. */
export async function openRecipe(
  sealed: SealedRecipe,
  jobId: string,
  nodeId: string,
  privateKey: CryptoKey,
): Promise<Recipe> {
  const context = `${jobId}|${nodeId}`;
  const key = await contentKey(privateKey, await importPublic(sealed.epk), context);
  const packed = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64(sealed.iv), additionalData: text.encode(context) },
    key,
    fromBase64(sealed.data),
  );
  const json = await pipe(new Uint8Array(packed), new DecompressionStream("gzip"));
  return JSON.parse(new TextDecoder().decode(json)) as Recipe;
}

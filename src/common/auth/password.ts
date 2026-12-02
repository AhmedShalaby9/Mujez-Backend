import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
const derive = (password: string, salt: string) =>
  new Promise<Buffer>((resolve, reject) =>
    scrypt(
      password,
      salt,
      64,
      { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 },
      (error, key) => (error ? reject(error) : resolve(key)),
    ),
  );
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString("hex");
  return salt + ":" + (await derive(password, salt)).toString("hex");
}
export async function verifyPassword(
  password: string,
  encoded: string,
): Promise<boolean> {
  const [salt, hex] = encoded.split(":");
  if (!salt || !hex) return false;
  const actual = await derive(password, salt);
  const expected = Buffer.from(hex, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Rules for every password a person chooses (activation and change): 12 to
 * 256 characters with an upper-case letter, a lower-case letter, a number and
 * a symbol. Existing passwords keep working; the rules apply when one is set.
 */
export const PASSWORD_RULES = [
  { key: "length", test: (p: string) => p.length >= 12 },
  { key: "upper", test: (p: string) => /\p{Lu}/u.test(p) },
  { key: "lower", test: (p: string) => /\p{Ll}/u.test(p) },
  { key: "number", test: (p: string) => /\p{Nd}/u.test(p) },
  { key: "symbol", test: (p: string) => /[^\p{L}\p{Nd}\s]/u.test(p) },
] as const;
export const PASSWORD_POLICY_MESSAGE =
  "Password must be at least 12 characters and include an upper-case letter, a lower-case letter, a number and a symbol";
export const isStrongPassword = (p: unknown): p is string =>
  typeof p === "string" &&
  p.length <= 256 &&
  PASSWORD_RULES.every((r) => r.test(p));

export function ownerEmailVerificationTokenFromHash(hash: string): string | null {
  if (!hash.startsWith("#")) return null;
  const token = new URLSearchParams(hash.slice(1)).get("verificarCorreo");
  return token && token.length >= 32 ? token : null;
}

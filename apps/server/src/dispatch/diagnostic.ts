// Redact before truncation so a credential crossing the limit cannot leave a prefix.
export function dispatchDiagnostic(message: string, token: string | null, secret: string | null) {
  const values = [token, secret].filter((value): value is string => !!value);
  for (const value of values.sort((a, b) => b.length - a.length)) {
    message = message.replaceAll(value, "[redacted]");
  }
  return message.replace(/\bBearer[ \t]+[^\s"',;]+/gi, "Bearer [redacted]").slice(0, 4096);
}

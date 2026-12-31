// The API accepts precise UTC instants. A date input only edits their calendar day.
export function credentialExpiry(day: string, previous?: string | null) {
  if (!day) return null;
  if (previous && previous.slice(0, 10) === day) return previous;
  return new Date(day + "T23:59:59.999Z").toISOString();
}

import { TRPCError } from "@trpc/server";
import { or, sql, type SQLWrapper } from "drizzle-orm";
import { z } from "zod";

// Only standalone positive decimal references have special meaning.
export function forgeReference(term?: string) {
  if (!term || !/^[#!][1-9][0-9]*$/.test(term)) return undefined;
  return { mergeRequest: term.startsWith("!"), number: term.slice(1) };
}

// Match each displayed field independently. Punctuation such as % and _ is literal.
export function matchesSearch(term: string | undefined, ...fields: SQLWrapper[]) {
  if (!term) return undefined;
  return or(...fields.map(field => sql`strpos(lower((${field})::text), lower(${term})) > 0`));
}

// Keep PostgreSQL's microseconds. Converting the boundary to a JS Date can
// skip neighbouring rows within the same millisecond.
export const cursorTime = (column: SQLWrapper) => sql<string>`${column}::text`;
export function beforeCursor(cursor: string | undefined, time: SQLWrapper, id: SQLWrapper) {
  if (!cursor) return undefined;
  try {
    const [stamp, uuid] = z
      .tuple([z.string().max(40), z.string().uuid()])
      .parse(JSON.parse(Buffer.from(cursor, "base64url").toString()));
    if (!Number.isFinite(Date.parse(stamp))) throw new Error();
    return sql`(${time}, ${id}) < (${stamp}, ${uuid})`;
  } catch {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid page cursor" });
  }
}

export function page<T extends { id: string; stamp: string }>(rows: T[], limit: number) {
  const last = rows[limit - 1];
  const nextCursor =
    rows.length > limit ? Buffer.from(JSON.stringify([last.stamp, last.id])).toString("base64url") : null;
  return { items: rows.slice(0, limit), nextCursor };
}

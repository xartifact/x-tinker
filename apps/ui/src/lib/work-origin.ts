import { useLocation } from "@tanstack/react-router";

export type WorkOrigin = {
  page: "runtime" | "repository" | "queue";
  entry: string;
  eventId: string;
};

declare module "@tanstack/react-router" {
  interface HistoryState {
    workOrigin?: WorkOrigin;
  }
}

// Store only navigation identifiers. Shared links never include the source filters.
export function useWorkOrigin(page: WorkOrigin["page"]) {
  const entry = useLocation({ select: location => location.state.__TSR_key });
  return (eventId: string) => entry ? { workOrigin: { page, entry, eventId } } : {};
}

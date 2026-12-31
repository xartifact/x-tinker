import { createTRPCReact } from "@trpc/react-query";
import { httpBatchLink, splitLink } from "@trpc/client";
import type { AppRouter } from "../../server/src/trpc/router";

export const trpc = createTRPCReact<AppRouter>();

export const createClient = (token: string) => {
  const transport = (methodOverride?: "POST") => httpBatchLink<AppRouter>({
    url: "/trpc",
    methodOverride,
    headers: { authorization: "Bearer " + token },
    async fetch(url, init) {
      const response = await fetch(url, { ...init, redirect: "error" });
      if (response.status === 401) window.location.reload();
      return response;
    },
  });
  return trpc.createClient({
    links: [splitLink({
      // Keep pasted error messages out of request URLs and access logs.
      condition: op => op.path === "events.page" ||
        ((op.path === "work.page" || op.path === "repositoryEvents.page") &&
          !!op.input && typeof op.input === "object" && "search" in op.input && !!op.input.search),
      true: transport("POST"),
      false: transport(),
    })],
  });
};

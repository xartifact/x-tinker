import { StrictMode, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { trpc, createClient } from "./trpc";
import { router } from "./routes/_index";
import { Button } from "./components/ui/button";
import { Input } from "./components/ui/input";
import { LocaleProvider, useLocale } from "./i18n/locale";
import { Brand, LanguagePicker } from "./components/layout";
import "./app.css";

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1 } } });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

function App() {
  const { t } = useLocale();
  const [client, setClient] = useState<ReturnType<typeof createClient>>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<"" | "adminDisabled" | "adminDenied" | "adminUnavailable">("");

  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const token = String(new FormData(event.currentTarget).get("token")).trim();
    setPending(true);
    setError("");
    try {
      const response = await fetch("/trpc/session", {
        headers: { authorization: "Bearer " + token }, redirect: "error", cache: "no-store",
      });
      if (response.status === 503) return setError("adminDisabled");
      if (!response.ok || !(await response.json()).authenticated) return setError("adminDenied");
      setClient(() => createClient(token));
    } catch {
      setError("adminUnavailable");
    } finally {
      setPending(false);
    }
  }

  if (!client) return (
    <main className="login-screen grid min-h-dvh place-items-center p-4">
      <form onSubmit={login} aria-busy={pending} className="w-full max-w-md space-y-6 rounded-2xl border bg-card p-5 shadow-[var(--xa-shadow-raised)] sm:p-8">
        <div className="flex items-center justify-between gap-1"><Brand /><LanguagePicker /></div>
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{t("loginTitle")}</h1>
          <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{t("loginHint")}</p>
        </div>
        <label className="block space-y-2 text-sm">
          <span>{t("adminToken")}</span>
          <Input className="h-11" aria-invalid={!!error} onChange={() => setError("")} name="token" type="password" required autoComplete="current-password" />
        </label>
        {error && <p role="alert" className="text-sm text-destructive">{t(error)}</p>}
        <Button className="h-11 w-full" disabled={pending}>{t(pending ? "signingIn" : "signIn")}</Button>
      </form>
    </main>
  );

  return (
    <trpc.Provider client={client} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </trpc.Provider>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <LocaleProvider><App /></LocaleProvider>
  </StrictMode>
);

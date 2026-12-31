import { useNamespace } from "./namespaces";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation } from "@tanstack/react-router";
import { Search, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useLocale } from "../i18n/locale";
import { Input } from "./ui/input";

// A history entry identifies the in-memory draft without storing its text in browser history.
export function useListSearch(list: "runtime" | "repository" | "work") {
  const namespace = useNamespace();
  const entry = useLocation({ select: location => location.state.__TSR_key });
  const client = useQueryClient();
  const [search, setSearch] = useState(() => client.getQueryData<string>(["listSearch", namespace, list, entry]) ?? "");
  const [query, setQuery] = useState(search.trim());
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    client.setQueryData(["listSearch", namespace, list, entry], search);
  }, [client, namespace, list, entry, search]);
  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), 250);
    return () => clearTimeout(timer);
  }, [search]);
  function clear() {
    setSearch("");
    setQuery("");
    input.current?.focus();
  }
  return {
    input, search, setSearch, query, clear,
    searching: query !== search.trim(),
    submit: () => setQuery(search.trim()),
  };
}

export function ListSearch({ field, label, placeholder }: {
  field: ReturnType<typeof useListSearch>;
  label: string;
  placeholder: string;
}) {
  const { t } = useLocale();
  // Keep provisional IME input out of both the query cache and the results panel.
  const [candidate, setCandidate] = useState<string>();
  return (
    <div className="relative col-span-2 min-w-0 xl:flex-1">
      <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input ref={field.input} type="search" maxLength={256} autoComplete="off" aria-label={label}
        placeholder={placeholder} value={candidate ?? field.search}
        onChange={event => {
          if (candidate !== undefined) setCandidate(event.target.value);
          else field.setSearch(event.target.value);
        }}
        onCompositionStart={event => setCandidate(event.currentTarget.value)}
        onCompositionEnd={event => {
          field.setSearch(event.currentTarget.value);
          setCandidate(undefined);
        }}
        onKeyDown={event => {
          if (candidate !== undefined || event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Escape" && field.search) {
            event.preventDefault();
            field.clear();
          }
          if (event.key === "Enter") {
            event.preventDefault();
            field.submit();
          }
        }}
        className="h-11 pr-11 pl-9 md:h-9 md:pr-9 [&::-webkit-search-cancel-button]:hidden" />
      {field.search && (
        <button type="button" onClick={field.clear} aria-label={t("clearKeyword")} title={t("clearKeyword")}
          className="absolute inset-y-0 right-0 grid w-11 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground md:w-9">
          <X aria-hidden className="size-4" />
        </button>
      )}
    </div>
  );
}

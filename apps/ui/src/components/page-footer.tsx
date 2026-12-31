import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { ArrowUp, LoaderCircle, RotateCw } from "lucide-react";
import { useLocale } from "../i18n/locale";
import { Button } from "./ui/button";

type PageQuery = {
  hasNextPage: boolean;
  isFetching: boolean;
  isFetchingNextPage: boolean;
  isFetchNextPageError: boolean;
  isError: boolean;
  fetchNextPage: () => Promise<unknown>;
  data?: { pages: unknown[] };
};

type FooterProps = {
  query: PageQuery;
  children: ReactNode;
  decisionsPaused?: boolean;
  filterInput: RefObject<HTMLInputElement | null>;
  rowCount: number;
};

export function PageFooter({ query, children, decisionsPaused, filterInput, rowCount }: FooterProps) {
  const { t } = useLocale();
  const summary = useRef<HTMLParagraphElement>(null);
  const nextRow = useRef<number | null>(null);
  const pages = query.data?.pages.length;
  const failed = query.isFetchNextPageError;
  const loading = query.isFetchingNextPage;

  function returnToFilters() {
    nextRow.current = null;
    const input = filterInput.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    input.closest("section")?.scrollIntoView({ block: "start" });
  }

  // A delivery may join an existing group, so count visible rows, not records.
  function rows() {
    return summary.current?.closest("section")?.querySelectorAll<HTMLElement>("[data-page-row]");
  }
  useLayoutEffect(() => {
    if (loading || nextRow.current === null) return;
    const index = nextRow.current;
    nextRow.current = null;
    if (query.isError) return;
    const target = rows()?.[index] ?? summary.current;
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "nearest" });
  }, [pages, loading, query.isError]);

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-3">
      <p ref={summary} role="status" tabIndex={-1} className="text-xs text-muted-foreground">
        {children}
      </p>
      {(rowCount >= 10 || query.hasNextPage || (pages ?? 0) > 1) && (
        <Button type="button" variant="ghost" size="sm" className="ml-auto text-primary" onClick={returnToFilters}>
          <ArrowUp aria-hidden />{t("backToFilters")}
        </Button>
      )}
      {failed && <p role="alert" className="basis-full text-sm text-destructive">{t(decisionsPaused ? "nextWorkPageFailed" : "nextPageFailed")}</p>}
      {query.hasNextPage && (!query.isError || failed) && (
        <Button variant="outline" className="h-11 max-sm:w-full md:h-9"
          aria-disabled={query.isFetching}
          onBlur={(event) => { if (event.relatedTarget) nextRow.current = null; }}
          onClick={() => {
            if (query.isFetching) return;
            nextRow.current = rowCount;
            void query.fetchNextPage();
          }}>
          {loading ? <LoaderCircle aria-hidden className="motion-safe:animate-spin" /> : failed && <RotateCw aria-hidden />}
          {t(loading ? "loadingMore" : failed ? "retryNextPage" : "loadMore")}
        </Button>
      )}
    </div>
  );
}

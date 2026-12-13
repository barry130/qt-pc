import { useCallback, useLayoutEffect, useMemo, useReducer, useRef, type RefObject } from "react";
import type { Track } from "@/types";
import { useRouter } from "@tanstack/react-router";
import { appendUnique, createPagedAllJob, splitPage, type PageResult } from "@/lib/paged-all";
import { clearSearchResults, rememberSearchResults, searchResultsFor, type SearchHit, type SearchResults } from "@/lib/search-results";
import { useAuthStore } from "@/stores/auth";

export function useSearchResults(options: {
  resetKey: string;
  pageSize: number;
  fetchPage: (page: number) => Promise<PageResult<SearchHit>>;
  keyOf: (hit: SearchHit) => string;
}) {
  const { resetKey, pageSize } = options;
  const historyKey = useRouter().history.location?.state.__TSR_key;
  const session = useAuthStore((store) => store.session);
  const viewport = useRef<HTMLDivElement>(null);
  const [revision, reload] = useReducer((value: number) => value + 1, 0);
  const [attempt, retry] = useReducer((value: number) => value + 1, 0);
  const results = useMemo(
    () => searchResultsFor(JSON.stringify([historyKey, resetKey]), session, revision === 0),
    [historyKey, resetKey, session, revision],
  );
  const [, redraw] = useReducer((value: number) => value + 1, 0);
  const latest = useRef(options);
  useLayoutEffect(() => { latest.current = options; });

  useLayoutEffect(() => {
    clearSearchResults();
    const container = viewport.current;
    if (container && container.scrollTop !== results.scrollTop) {
      container.scrollTop = results.scrollTop;
      container.dispatchEvent(new Event("scroll"));
    }
    return () => {
      if (!historyKey || !container || results.snapshot.items.length === 0) return;
      results.scrollTop = container.scrollTop;
      rememberSearchResults(results);
    };
  }, [results, historyKey]);

  useLayoutEffect(() => {
    const original = results.snapshot;
    if (original.finished && original.error === null) return;
    const { fetchPage, keyOf } = latest.current;
    const job = createPagedAllJob<SearchHit>({
      pageSize, keyOf, maxPages: 12,
      fetchPage(page) {
        const cached = results.pages.get(page);
        if (cached) return cached;
        const request = fetchPage(page).then((result) => {
          if (page !== 1) return result;
          const { list, hasMore } = splitPage(result, pageSize);
          return { list: appendUnique([], list, keyOf, new Set()), hasMore };
        }).catch((error: unknown) => {
          results.pages.delete(page);
          throw error;
        });
        results.pages.set(page, request);
        return request;
      },
    });
    return job.subscribe((state) => {
      const replaying = !state.finished && state.items.length < original.items.length;
      results.snapshot = replaying ? { ...state, items: original.items, loading: false } : state;
      if (state.finished && state.error === null) results.pages.clear();
      redraw();
    });
  }, [results, pageSize, attempt]);

  const restart = useCallback(() => { clearSearchResults(); reload(); }, []);
  const setFilter = (value: string) => {
    results.filter = value;
    results.anchor = undefined;
    results.scrollTop = 0;
    if (viewport.current) viewport.current.scrollTop = 0;
    redraw();
  };
  return { ...results.snapshot, results, viewport, reload: restart, retry, setFilter };
}

export function useSearchAnchor(viewport: RefObject<HTMLDivElement | null>, results: SearchResults, tracks: Track[]) {
  useLayoutEffect(() => {
    const box = viewport.current;
    const group = box?.querySelector<HTMLElement>("[data-track-row]")?.parentElement;
    if (!box || !group || !tracks.length) return;
    const measure = () => {
      const first = group.firstElementChild as HTMLElement | null;
      if (!first) return;
      const height = first.getBoundingClientRect().height;
      if (!height) return;
      const origin = group.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
      return { height, origin };
    };
    let geometry = measure();
    const capture = () => {
      if (!geometry || box.scrollTop <= geometry.origin) {
        results.anchor = undefined;
        return;
      }
      const top = box.scrollTop - geometry.origin;
      const index = Math.floor(top / geometry.height);
      const track = tracks[index];
      if (track) results.anchor = { platform: track.platform, id: track.id, offset: top - index * geometry.height };
    };
    const restore = () => {
      geometry = measure();
      const anchor = results.anchor;
      if (!geometry || !anchor) return;
      const index = tracks.findIndex((track) => track.platform === anchor.platform && track.id === anchor.id);
      if (index < 0) return;
      const top = geometry.origin + geometry.height * index + Math.min(anchor.offset, geometry.height - 1);
      if (Math.abs(top - box.scrollTop) > 0.5) {
        box.scrollTop = top;
        box.dispatchEvent(new Event("scroll"));
      }
    };
    restore();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(restore);
    observer?.observe(group);
    box.addEventListener("scroll", capture, { passive: true });
    return () => {
      observer?.disconnect();
      box.removeEventListener("scroll", capture);
    };
  }, [viewport, results, tracks]);
}

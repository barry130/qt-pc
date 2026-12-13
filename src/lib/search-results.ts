import type { Album, Artist, AuthSession, Playlist, Track } from "@/types";
import type { PageResult, PagedAllState } from "@/lib/paged-all";

export type SearchHit =
  | { kind: "song"; track: Track }
  | { kind: "playlist"; playlist: Playlist }
  | { kind: "artist"; artist: Artist }
  | { kind: "album"; album: Album };

export interface SearchResults {
  key: string;
  session: AuthSession | null;
  pages: Map<number, Promise<PageResult<SearchHit>>>;
  snapshot: PagedAllState<SearchHit>;
  scrollTop: number;
  filter: string;
  anchor?: { platform: string; id: string; offset: number };
}

let previous: SearchResults | undefined;
let expiry: ReturnType<typeof setTimeout> | undefined;

export function clearSearchResults(): number {
  const count = previous ? 1 : 0;
  clearTimeout(expiry);
  previous = undefined;
  return count;
}

export function rememberSearchResults(results: SearchResults): void {
  clearSearchResults();
  previous = results;
  expiry = setTimeout(clearSearchResults, 5 * 60_000);
}

export function searchResultsFor(key: string, session: AuthSession | null, restore: boolean): SearchResults {
  if (restore && previous?.key === key && previous.session === session) return previous;
  return {
    key, session, pages: new Map(), scrollTop: 0, filter: "",
    snapshot: { items: [], loading: true, finished: false, progress: null, error: null },
  };
}

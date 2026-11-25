import { useCallback, useEffect, useRef, useState } from "react";
import {
  isCancelledError,
  isJobTimeoutError,
  startSearchJob,
  type JobHandle,
} from "@/lib/jobs";
import {
  compileQuery,
  DEFAULT_SEARCH_QUERY,
  emptySearchResult,
  executeSearch,
  findNearestMatchIndex,
  isPotentiallyBacktrackingRegex,
  LARGE_SEARCH_BYTES,
  SEARCH_BUDGET_MS,
  SEARCH_DEBOUNCE_MS,
  stepMatchIndex,
  type SearchDocuments,
  type SearchMatch,
  type SearchPane,
  type SearchQuery,
  type SearchResult,
  type SearchScope,
  type SearchSelections,
} from "@/lib/search";
import { useAppStore } from "@/stores/appStore";

export interface UseTextSearchOptions {
  sessionKey: string;
  docs: SearchDocuments;
  selections?: SearchSelections;
  defaultScope: SearchScope;
  allowedScopes: SearchScope[];
  /** Called whenever active match changes due to explicit navigation (Enter/F3/Next/Prev). */
  onNavigateMatch?: (match: SearchMatch) => void;
}

export interface UseTextSearchReturn {
  open: boolean;
  showReplace: boolean;
  query: SearchQuery;
  replacement: string;
  result: SearchResult | null;
  error: string | null;
  searching: boolean;
  activeIndex: number;
  activeMatch: SearchMatch | null;
  openFind: (withReplace?: boolean, seedText?: string) => void;
  closeFind: () => void;
  setShowReplace: (show: boolean) => void;
  updateQuery: (patch: Partial<SearchQuery>, immediate?: boolean) => void;
  setReplacement: (value: string) => void;
  nextMatch: () => void;
  prevMatch: () => void;
  recomputeNow: (overrideDocs?: SearchDocuments) => void;
  followOffset: (pane: SearchPane, offset: number) => void;
}

function docsTotalBytes(docs: SearchDocuments): number {
  return (docs.left?.length ?? 0) + (docs.right?.length ?? 0) + (docs.output?.length ?? 0);
}

export function useTextSearch({
  sessionKey,
  docs,
  selections,
  defaultScope,
  allowedScopes,
  onNavigateMatch,
}: UseTextSearchOptions): UseTextSearchReturn {
  const activeWorkspaceId = useAppStore((s) => s.activeWorkspaceId);
  const workspaceKey = activeWorkspaceId ?? "__default__";
  const persistedQuery = useAppStore((s) => s.workspaceSearchQueries?.[workspaceKey]);
  const setWorkspaceSearchQuery = useAppStore((s) => s.setWorkspaceSearchQuery);

  const [open, setOpen] = useState(false);
  const [showReplace, setShowReplace] = useState(false);
  const [query, setQuery] = useState<SearchQuery>(() => {
    if (!persistedQuery) {
      return { ...DEFAULT_SEARCH_QUERY, scope: defaultScope };
    }
    const base = { ...DEFAULT_SEARCH_QUERY, ...persistedQuery };
    const scope = allowedScopes.includes(base.scope) ? base.scope : defaultScope;
    return { ...base, scope };
  });
  const [replacement, setReplacement] = useState("");
  const [result, setResult] = useState<SearchResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);

  const docsRef = useRef(docs);
  docsRef.current = docs;
  const selectionsRef = useRef(selections);
  selectionsRef.current = selections;
  const queryRef = useRef(query);
  queryRef.current = query;
  const resultRef = useRef(result);
  resultRef.current = result;
  const activeIndexRef = useRef(activeIndex);
  activeIndexRef.current = activeIndex;
  const lastAnchorRef = useRef<{ pane: SearchPane; offset: number } | null>(null);
  const onNavigateRef = useRef(onNavigateMatch);
  onNavigateRef.current = onNavigateMatch;

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeHandleRef = useRef<JobHandle<SearchResult> | null>(null);
  const searchSeqRef = useRef(0);

  const cancelPending = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (activeHandleRef.current) {
      const h = activeHandleRef.current;
      activeHandleRef.current = null;
      h.cancel();
    }
  }, []);

  useEffect(() => cancelPending, [cancelPending]);

  const applySearchResult = useCallback((res: SearchResult) => {
    setResult(res);
    setError(null);
    setSearching(false);
    if (res.matches.length === 0) {
      setActiveIndex(-1);
      return;
    }
    const anchor = lastAnchorRef.current;
    const nextIdx = anchor
      ? findNearestMatchIndex(res.matches, anchor.offset, anchor.pane)
      : 0;
    setActiveIndex(nextIdx);
    if (nextIdx >= 0 && res.matches[nextIdx]) {
      lastAnchorRef.current = {
        pane: res.matches[nextIdx].pane,
        offset: res.matches[nextIdx].from,
      };
    }
  }, []);

  const runSearchExecution = useCallback(
    (q: SearchQuery, targetDocs: SearchDocuments, targetSelections?: SearchSelections) => {
      cancelPending();
      const seq = ++searchSeqRef.current;

      if (q.text.length === 0) {
        setResult(emptySearchResult(q));
        setError(null);
        setSearching(false);
        setActiveIndex(-1);
        return;
      }

      const compiled = compileQuery(q);
      if ("error" in compiled) {
        setResult(emptySearchResult(q));
        setError(compiled.error);
        setSearching(false);
        setActiveIndex(-1);
        return;
      }

      const totalBytes = docsTotalBytes(targetDocs);
      const needsWorker =
        totalBytes >= LARGE_SEARCH_BYTES ||
        (q.regex && isPotentiallyBacktrackingRegex(q.text));

      if (!needsWorker) {
        const out = executeSearch(targetDocs, q, { selections: targetSelections });
        if (seq !== searchSeqRef.current) return;
        if ("error" in out) {
          setResult(emptySearchResult(q));
          setError(out.error);
          setSearching(false);
          setActiveIndex(-1);
        } else {
          applySearchResult(out.result);
        }
        return;
      }

      // Large documents (>= 1 MB) or potentially backtracking regexes run in a
      // terminable Web Worker with a hard 2 s budget.
      setSearching(true);
      setError(null);
      const handle = startSearchJob({
        docs: targetDocs,
        query: q,
        selections: targetSelections,
        timeoutMs: SEARCH_BUDGET_MS,
        sessionKey: `search:${sessionKey}`,
      });
      activeHandleRef.current = handle;

      void handle.promise.then(
        (res) => {
          if (activeHandleRef.current === handle) activeHandleRef.current = null;
          if (seq !== searchSeqRef.current) return;
          applySearchResult(res);
        },
        (err: unknown) => {
          if (activeHandleRef.current === handle) activeHandleRef.current = null;
          if (seq !== searchSeqRef.current) return;
          if (isCancelledError(err)) return;
          setSearching(false);
          setResult(emptySearchResult(q));
          setActiveIndex(-1);
          if (isJobTimeoutError(err)) {
            setError(err.message);
          } else {
            setError(err instanceof Error ? err.message : String(err));
          }
        }
      );
    },
    [cancelPending, applySearchResult, sessionKey]
  );

  const scheduleSearch = useCallback(
    (q: SearchQuery, immediate: boolean, overrideDocs?: SearchDocuments) => {
      cancelPending();
      const targetDocs = overrideDocs ?? docsRef.current;
      const targetSels = selectionsRef.current;
      if (immediate || q.text.length === 0) {
        runSearchExecution(q, targetDocs, targetSels);
        return;
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        runSearchExecution(q, docsRef.current, selectionsRef.current);
      }, SEARCH_DEBOUNCE_MS);
    },
    [cancelPending, runSearchExecution]
  );

  // Recompute matches whenever docs or selection bounds change while find is open (or query active).
  const leftDoc = docs.left;
  const rightDoc = docs.right;
  const outputDoc = docs.output;
  const selKey = query.inSelection
    ? `${selections?.left?.from ?? ""}:${selections?.left?.to ?? ""}|${selections?.right?.from ?? ""}:${selections?.right?.to ?? ""}|${selections?.output?.from ?? ""}:${selections?.output?.to ?? ""}`
    : "";

  useEffect(() => {
    if (!open || queryRef.current.text.length === 0) return;
    scheduleSearch(queryRef.current, false);
  }, [open, leftDoc, rightDoc, outputDoc, selKey, scheduleSearch]);

  const updateQuery = useCallback(
    (patch: Partial<SearchQuery>, immediate = false) => {
      const next: SearchQuery = { ...queryRef.current, ...patch };
      queryRef.current = next;
      setQuery(next);
      setWorkspaceSearchQuery(workspaceKey, next);
      if (open) {
        scheduleSearch(next, immediate);
      }
    },
    [open, scheduleSearch, setWorkspaceSearchQuery, workspaceKey]
  );

  const openFind = useCallback(
    (withReplace = false, seedText?: string) => {
      setOpen(true);
      if (withReplace) setShowReplace(true);
      if (seedText !== undefined && seedText.length > 0 && !seedText.includes("\n")) {
        const next: SearchQuery = { ...queryRef.current, text: seedText };
        setQuery(next);
        queryRef.current = next;
        setWorkspaceSearchQuery(workspaceKey, next);
        scheduleSearch(next, true);
      } else if (queryRef.current.text.length > 0) {
        scheduleSearch(queryRef.current, true);
      }
    },
    [scheduleSearch, setWorkspaceSearchQuery, workspaceKey]
  );

  const closeFind = useCallback(() => {
    cancelPending();
    setOpen(false);
    setSearching(false);
  }, [cancelPending]);

  const stepMatch = useCallback((dir: "next" | "prev") => {
    const res = resultRef.current;
    if (!res || res.matches.length === 0) return;
    const nextIdx = stepMatchIndex(activeIndexRef.current, res.matches.length, dir);
    setActiveIndex(nextIdx);
    const match = res.matches[nextIdx];
    if (match) {
      lastAnchorRef.current = { pane: match.pane, offset: match.from };
      onNavigateRef.current?.(match);
    }
  }, []);

  const nextMatch = useCallback(() => stepMatch("next"), [stepMatch]);
  const prevMatch = useCallback(() => stepMatch("prev"), [stepMatch]);

  const recomputeNow = useCallback(
    (overrideDocs?: SearchDocuments) => {
      if (!open && queryRef.current.text.length === 0) return;
      scheduleSearch(queryRef.current, true, overrideDocs);
    },
    [open, scheduleSearch]
  );

  const followOffset = useCallback((pane: SearchPane, offset: number) => {
    lastAnchorRef.current = { pane, offset };
    const res = resultRef.current;
    if (!res || res.matches.length === 0) return;
    const nearest = findNearestMatchIndex(res.matches, offset, pane);
    if (nearest >= 0) {
      setActiveIndex(nearest);
    }
  }, []);

  const activeMatch =
    result && activeIndex >= 0 && activeIndex < result.matches.length
      ? result.matches[activeIndex]
      : null;

  return {
    open,
    showReplace,
    query,
    replacement,
    result,
    error,
    searching,
    activeIndex,
    activeMatch,
    openFind,
    closeFind,
    setShowReplace,
    updateQuery,
    setReplacement,
    nextMatch,
    prevMatch,
    recomputeNow,
    followOffset,
  };
}

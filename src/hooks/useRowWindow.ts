import { useCallback, useLayoutEffect, useRef, useState } from "react";

export function useRowWindow<ElementType extends HTMLElement = HTMLDivElement>(count: number, viewport?: React.RefObject<HTMLDivElement | null>, columns = 1) {
  const enabled = viewport !== undefined && count > 60;
  const grid = columns > 1;
  const buffer = grid ? 3 : 12;
  const guard = grid ? 1 : 3;
  const defaultHeight = grid ? 200 : 56;
  const rows = Math.ceil(count / columns);
  const group = useRef<ElementType>(null);
  const pendingFocus = useRef<number | null>(null);
  const [range, setRange] = useState({ start: 0, end: grid ? 7 : 32, height: defaultHeight });
  const start = enabled ? Math.min(range.start, Math.max(0, rows - buffer)) : 0;
  const end = enabled ? Math.min(rows, range.end) : rows;

  const update = useCallback((top: number, size: number, height: number) => {
    const first = Math.max(0, Math.min(rows - 1, Math.floor(top / height)));
    const limit = first + Math.ceil(size / height) + 1;
    setRange((previous) => {
      if (height === previous.height && (previous.start === 0 || first >= previous.start + guard)
        && (previous.end >= rows || limit <= previous.end - guard)) return previous;
      return { start: Math.max(0, first - buffer), end: Math.min(rows, limit + buffer), height };
    });
  }, [rows, buffer, guard]);

  useLayoutEffect(() => {
    if (!enabled) return;
    const list = group.current;
    const box = viewport.current ?? list?.closest<HTMLElement>("[data-track-viewport], [data-cover-viewport]");
    if (!box || !list) return;
    let height = defaultHeight;
    const scroll = () => update(box.scrollTop, box.clientHeight || height * 10, height);
    const measure = () => {
      const measured = list.firstElementChild?.getBoundingClientRect().height;
      if (measured) height = measured + (grid ? parseFloat(getComputedStyle(list).rowGap) || 0 : 0);
      else if (grid) return;
      scroll();
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(box);
    observer?.observe(list);
    box.addEventListener("scroll", scroll, { passive: true });
    return () => {
      observer?.disconnect();
      box.removeEventListener("scroll", scroll);
    };
  }, [enabled, update, viewport, defaultHeight, grid, columns]);

  useLayoutEffect(() => {
    const target = pendingFocus.current;
    if (target === null) return;
    pendingFocus.current = null;
    const element = group.current?.children.item(target - start * columns);
    if (element instanceof HTMLElement) element.focus();
  }, [start, end, columns]);

  const centerRow = useCallback((index: number) => {
    const box = viewport?.current;
    if (!box || index < 0 || index >= count) return;
    const size = box.clientHeight || range.height * 10;
    box.scrollTop = Math.max(0, Math.floor(index / columns) * range.height - (size - range.height) / 2);
    update(box.scrollTop, size, range.height);
  }, [count, range.height, update, viewport, columns]);

  const focusRow = useCallback((index: number) => {
    if (index < 0 || index >= count) return;
    const row = group.current?.children.item(index - start * columns);
    if (row instanceof HTMLElement) {
      row.focus();
      return;
    }
    pendingFocus.current = index;
    centerRow(index);
  }, [count, centerRow, start, columns]);

  return {
    group, start: start * columns, end: Math.min(count, end * columns),
    centerRow: enabled ? centerRow : undefined,
    focusRow: enabled ? focusRow : undefined,
    style: enabled ? {
      paddingTop: start * range.height,
      paddingBottom: (rows - end) * range.height,
      overflowAnchor: "none" as const,
    } : undefined,
  };
}

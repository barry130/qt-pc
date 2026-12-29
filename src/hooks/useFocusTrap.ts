import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE_SELECTOR = "a[href], button, input:not([type=hidden]), select, textarea, [tabindex]";
const activeTraps: HTMLElement[] = [];

/** Keeps keyboard focus inside the active dialog and returns it to the opener on close. */
export function useFocusTrap(
  ref: RefObject<HTMLElement | null>,
  active: boolean,
  onClose: () => void,
): void {
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    const node = ref.current;
    if (!active || !node) return;
    const current = document.activeElement;
    const restore = current instanceof HTMLElement && !node.contains(current) ? current : null;
    activeTraps.push(node);
    // Enter through the dialog itself unless a child already received autofocus.
    if (!node.contains(current)) node.focus({ preventScroll: true });

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || activeTraps.at(-1) !== node) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const items = Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        item => item.tabIndex >= 0 && !item.matches(":disabled") &&
          !item.closest('[hidden], [aria-hidden="true"], [inert]'),
      );
      const focused = items.findIndex(item => item === document.activeElement);
      const edge = event.shiftKey ? 0 : items.length - 1;
      if (focused === -1 || focused === edge) {
        event.preventDefault();
        const target = (event.shiftKey ? items.at(-1) : items[0]) ?? node;
        target.focus({ preventScroll: true });
      }
    };

    // Let controls such as Select handle Escape before the dialog sees it.
    document.addEventListener("keydown", onKeyDown);
    return () => {
      const wasTop = activeTraps.at(-1) === node;
      const index = activeTraps.lastIndexOf(node);
      if (index !== -1) activeTraps.splice(index, 1);
      document.removeEventListener("keydown", onKeyDown);
      const parent = activeTraps.at(-1);
      if (!wasTop) return;
      if (restore?.isConnected && (!parent || parent.contains(restore))) {
        restore.focus({ preventScroll: true });
      } else if (parent && !parent.contains(document.activeElement)) {
        parent.focus({ preventScroll: true });
      }
    };
  }, [active, ref]);
}

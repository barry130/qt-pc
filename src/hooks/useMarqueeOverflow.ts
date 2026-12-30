import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties } from "react";

/** Measure a single unwrapped lyric on text, font or viewport changes only. */
export function useMarqueeOverflow<Outer extends HTMLElement, Inner extends HTMLElement>(text: string, enabled: boolean, textStyle?: CSSProperties) {
  const outerRef = useRef<Outer>(null);
  const textRef = useRef<Inner>(null);
  const [overflow, setOverflow] = useState(0);

  const measure = useCallback((): void => {
    const outer = outerRef.current;
    const content = textRef.current;
    if (!outer || !content) return;
    // clientWidth 包含两侧 padding，文本只能使用内容区的宽度。
    // 把 px-4 的留白算进去会少滚 32px，让末字停在右侧裁剪 / 渐隐区。
    const style = window.getComputedStyle(outer);
    const contentWidth = Math.max(0, outer.clientWidth
      - (Number.parseFloat(style.paddingLeft) || 0)
      - (Number.parseFloat(style.paddingRight) || 0));
    // max-content 的自然文本宽度不受 transform 动画影响。
    const nextOverflow = Math.max(0, content.scrollWidth - contentWidth);
    setOverflow((current) => current === nextOverflow ? current : nextOverflow);
  }, []);

  useLayoutEffect(() => {
    if (enabled) measure();
  }, [enabled, measure, text, textStyle]);

  // 只有挂载的新文本节点需要重新观察，父组件重建样式对象时复用已有监听。
  useLayoutEffect(() => {
    const outer = outerRef.current;
    const content = textRef.current;
    if (!enabled || !outer || !content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(outer);
    observer.observe(content);
    return () => observer.disconnect();
  }, [enabled, measure, text]);

  return { outerRef, textRef, overflow: enabled ? overflow : 0 };
}

// @vitest-environment jsdom
/**
 * 共享翻页条与标签条（2026-12-01 全站 UI 统一）：曲库维护、听歌报告、播客字幕三处翻页，
 * 曲库维护与 AI 设置两处标签页都改用这两个组件，这里锁住它们的语义与键盘行为。
 */
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Pagination, Tabs } from "@/components/ui";

afterEach(cleanup);

describe("Pagination", () => {
  it("按边界禁用翻页按钮，位置文字放在两个按钮之间", () => {
    const onPrev = vi.fn();
    const onNext = vi.fn();
    render(<Pagination status="1 / 3" canPrev={false} canNext onPrev={onPrev} onNext={onNext} />);
    const nav = screen.getByRole("navigation", { name: "分页" });
    expect(nav.textContent).toContain("1 / 3");
    const prev = screen.getByRole("button", { name: "上一页" }) as HTMLButtonElement;
    const next = screen.getByRole("button", { name: "下一页" }) as HTMLButtonElement;
    expect(prev.disabled).toBe(true);
    expect(next.disabled).toBe(false);
    fireEvent.click(next);
    expect(onNext).toHaveBeenCalledTimes(1);
    expect(onPrev).not.toHaveBeenCalled();
  });

  it("支持摘要、自定义按钮名与导航名称", () => {
    render(
      <Pagination
        label="字幕分页"
        summary="共 120 条 · 1-30"
        status="1–30 / 120"
        prevLabel="前 30 句"
        nextLabel="后 30 句"
        canPrev
        canNext={false}
        onPrev={() => {}}
        onNext={() => {}}
      />,
    );
    const nav = screen.getByRole("navigation", { name: "字幕分页" });
    expect(nav.textContent).toContain("共 120 条 · 1-30");
    expect((screen.getByRole("button", { name: "后 30 句" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "前 30 句" }) as HTMLButtonElement).disabled).toBe(false);
  });
});

function TabsHarness(props: { disabled?: boolean }): React.JSX.Element {
  const [value, setValue] = useState<"a" | "b" | "c">("a");
  return (
    <>
      <Tabs
        label="测试标签"
        value={value}
        disabled={props.disabled}
        onChange={setValue}
        tabs={[
          { value: "a", label: "甲" },
          { value: "b", label: "乙", disabled: true },
          { value: "c", label: "丙" },
        ]}
        tabId={(key) => `tab-${key}`}
        panelId={(key) => `panel-${key}`}
      />
      <div id={`panel-${value}`} role="tabpanel" aria-labelledby={`tab-${value}`}>
        {value}
      </div>
    </>
  );
}

describe("Tabs", () => {
  it("只有当前标签进入 Tab 序列，并与面板互相关联", () => {
    render(<TabsHarness />);
    const [a, b, c] = screen.getAllByRole("tab") as HTMLButtonElement[];
    expect(screen.getByRole("tablist", { name: "测试标签" })).toBeTruthy();
    expect(a.getAttribute("aria-selected")).toBe("true");
    expect(a.tabIndex).toBe(0);
    expect(c.tabIndex).toBe(-1);
    expect(a.getAttribute("aria-controls")).toBe("panel-a");
    expect(a.hasAttribute("aria-pressed")).toBe(false);
    expect(b.disabled).toBe(true);
    expect(screen.getByRole("tabpanel", { name: "甲" }).textContent).toBe("a");
  });

  it("方向键跳过禁用项并循环，Home / End 到两端，焦点跟随", () => {
    render(<TabsHarness />);
    const list = screen.getByRole("tablist");
    const [a, , c] = screen.getAllByRole("tab") as HTMLButtonElement[];
    fireEvent.keyDown(list, { key: "ArrowRight" });
    expect(c.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(c);
    fireEvent.keyDown(list, { key: "ArrowRight" });
    expect(a.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(list, { key: "ArrowLeft" });
    expect(c.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(list, { key: "Home" });
    expect(a.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(a);
    fireEvent.keyDown(list, { key: "End" });
    expect(c.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tabpanel").textContent).toBe("c");
  });

  it("整组禁用时点击与方向键都不切换", () => {
    render(<TabsHarness disabled />);
    const list = screen.getByRole("tablist");
    const [a, , c] = screen.getAllByRole("tab") as HTMLButtonElement[];
    expect(a.disabled && c.disabled).toBe(true);
    fireEvent.click(c);
    fireEvent.keyDown(list, { key: "End" });
    expect(a.getAttribute("aria-selected")).toBe("true");
  });
});

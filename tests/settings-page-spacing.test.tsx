// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));

import { SettingsPage } from "@/components/SettingsPage";

it("设置页固定导航下方的首段内容留白很小", () => {
  const { container } = render(<SettingsPage section="unknown" />);

  const title = screen.getByRole("heading", { level: 1 });
  const content = container.querySelector(".min-h-0.flex-1.overflow-y-auto");

  expect(title.closest("header")).not.toBeNull();
  expect(content?.className).toContain("pt-1");
  expect(content?.className).toContain("pb-5");
  const globalTabs = container.querySelector(".shrink-0.px-6 > .border-b");
  expect(globalTabs?.className).toContain("mb-1");
});

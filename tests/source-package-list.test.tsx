// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { SourcePackageSection } from "@/components/settings/sections/SourcePackageSection";
import * as source from "@/source-scripts/source-update";
import { useSourceUpdateStore } from "@/stores/source-update";

vi.mock("@/hooks/useOfficialSiteUrl", () => ({ useOfficialSiteUrl: () => "" }));
vi.mock("@/hooks/useTauriEvent", () => ({ useTauriEvent: () => {} }));
vi.mock("@/source-scripts/source-update", async (original) => ({
  ...await original<typeof source>(),
  getSourceState: vi.fn(),
  activateSourcePack: vi.fn(),
  uninstallSourcePack: vi.fn(),
}));

function makePack(id: string, kind: source.SourcePackKind): source.SourcePackVo {
  return {
    id, kind, name: id, dir: id, versionCode: 7, versionName: "1.2", installSource: "file",
    installRef: "", installedAt: 0, updatedAt: 0, updateUrl: "", skipCodes: [],
    lastError: "", lastErrorAt: 0, lastProbeAt: 0,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  let local: source.SourceStateVo = {
    schema: 3, lastCheckAt: 0, activeMetaId: "meta-one", activeId: "play-one",
    packs: [makePack("meta-one", "meta"), makePack("meta-two", "meta"), makePack("play-one", "play")],
  };
  useSourceUpdateStore.setState({ local, offers: [], busy: false });
  vi.mocked(source.getSourceState).mockImplementation(async () => local);
  vi.mocked(source.activateSourcePack).mockImplementation(async (id, kind) => {
    local = { ...local, [kind === "meta" ? "activeMetaId" : "activeId"]: id || null };
  });
  vi.mocked(source.uninstallSourcePack).mockImplementation(async (id) => {
    local = { ...local, packs: local.packs.filter((pack) => pack.id !== id) };
  });
});

it("列表保留分组单选，停用只出现在生效数据包的更多操作里", async () => {
  render(<SourcePackageSection />);
  const meta = within(screen.getByRole("group", { name: "数据包" }));
  expect(meta.getAllByRole("radio")).toHaveLength(2);
  expect(screen.queryByRole("button", { name: /卸载|停用/ })).toBeNull();
  fireEvent.click(meta.getByRole("button", { name: "meta-one的更多操作" }));
  fireEvent.click(meta.getByRole("button", { name: /停用数据包/ }));
  await waitFor(() => expect(meta.queryByRole("radio", { checked: true })).toBeNull());
  expect(screen.getByText("已停用数据包（在线数据不可用）")).toBeTruthy();
  fireEvent.click(meta.getByRole("radio", { name: /启用 meta-two/ }));
  await waitFor(() => expect(meta.getByRole("radio", { checked: true }).getAttribute("aria-label")).toContain("meta-two"));
  expect(within(screen.getByRole("group", { name: "播放包" })).getByRole("radio", { checked: true })).toBeTruthy();
});

it("收起会取消卸载确认；卸载生效播放包前仍提示后果", async () => {
  render(<SourcePackageSection />);
  const more = screen.getByRole("button", { name: "play-one的更多操作" });
  fireEvent.click(more);
  expect(screen.queryByRole("button", { name: /停用数据包/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "卸载" }));
  const confirm = await screen.findByRole("button", { name: "确认卸载" });
  expect(screen.getByRole("alert").textContent).toContain("在线播放将不可用");
  fireEvent.keyDown(confirm, { key: "Escape" });
  expect(document.activeElement).toBe(more);
  fireEvent.click(more);
  fireEvent.click(screen.getByRole("button", { name: "卸载" }));
  expect(source.uninstallSourcePack).not.toHaveBeenCalled();
  await waitFor(() => expect((screen.getByRole("button", { name: "确认卸载" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "确认卸载" }));
  await waitFor(() => expect(screen.queryByRole("group", { name: "播放包" })).toBeNull());
  expect(source.uninstallSourcePack).toHaveBeenCalledWith("play-one");
});

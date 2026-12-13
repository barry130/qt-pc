// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { PlaybackState, Track } from "@/types";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => ({})) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => vi.fn()) }));

import * as ipc from "@/services/ipc";
import { QueuePanel } from "@/components/player/QueuePanel";
import { usePlayerStore } from "@/stores/player";
import { log } from "@/lib/logger";
import * as toast from "@/stores/toast";
import { editQueueWithUndo } from "@/lib/queue-undo";
import { packageContinuation } from "@/stores/packageContinuation";

const QUEUE: Track[] = ["A", "B", "C"].map((title) => ({
  id: title.toLowerCase(),
  platform: "wy",
  title,
  singer: "Singer",
  album: "Album",
  picUrl: "",
  duration: 100,
}));
const initialPlaybackState = usePlayerStore.getState().state as PlaybackState;

function row(title: string): HTMLElement {
  return screen.getByText(title).closest("[data-queue-index]") as HTMLElement;
}

function selectRow(title = "A"): void {
  fireEvent.click(screen.getByRole("button", { name: "批量管理" }));
  fireEvent.click(row(title));
}

beforeEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  usePlayerStore.setState({
    queue: QUEUE,
    queueIndex: 0,
    queueOpen: true,
    state: null,
    playAt: vi.fn(async () => {}),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("播放队列搜索", () => {
  it.each([8, 9])("清空后撤销时检查队列版本 %i，保留 2:31 暂停位置", async (revision) => {
    vi.spyOn(ipc, "getQueue").mockResolvedValueOnce({ tracks: QUEUE, index: 0, queueRevision: 7 })
      .mockResolvedValueOnce({ tracks: [], index: null, queueRevision: revision });
    vi.spyOn(ipc, "clearQueue").mockResolvedValue(undefined);
    const restore = vi.fn(async () => ({ applied: true, ticket: 0, target: null }));
    const previous = usePlayerStore.getState().playQueue;
    usePlayerStore.setState({ playQueue: restore, positionMs: 151000, state: { ...initialPlaybackState, status: "paused", track: QUEUE[0] } });
    try {
      await editQueueWithUndo("clear");
      const undo = toast.useToastStore.getState().items.at(-1)?.action;
      expect(undo).toBeTruthy();
      if (revision === 8) {
        await undo?.run();
        expect(restore).toHaveBeenCalledWith(QUEUE, 0, undefined, expect.any(Function), undefined, 8, 151000);
      } else {
        await expect(undo?.run()).rejects.toThrow("队列或播放状态已改变");
        expect(restore).not.toHaveBeenCalled();
      }
    } finally { usePlayerStore.setState({ playQueue: previous, positionMs: 0 }); }
  });

  it("补装音源包保留目标，改选后不再允许继续", async () => {
    const pending = packageContinuation({ track: QUEUE[1] });
    expect(pending.valid()).toBe(true);
    await usePlayerStore.getState().nextTrack();
    expect(pending.valid()).toBe(false);
  });

  it("筛选后按原始下标播放和移除，重复歌曲分别保留，禁用整队操作", () => {
    const remove = vi.spyOn(ipc, "queueRemoveAt").mockResolvedValue(undefined);
    const repeated = { ...QUEUE[1], singer: "Singer Two" };
    usePlayerStore.setState({ queue: [QUEUE[0], repeated, QUEUE[2], repeated] });
    render(<QueuePanel />);
    const search = screen.getByRole("searchbox", { name: "搜索播放队列" });
    fireEvent.change(search, { target: { value: "album TWO" } });
    const matches = screen.getAllByText("B").map((node) => node.closest<HTMLElement>("[data-queue-index]")!);
    expect(matches.map((match) => match.dataset.queueIndex)).toEqual(["1", "3"]);
    expect(screen.queryByText("A")).toBeNull();
    fireEvent.keyDown(matches[0], { key: "a", ctrlKey: true });
    expect(screen.queryByRole("button", { name: /全选|清空|保存到歌单|批量管理/ })).toBeNull();
    fireEvent.click(matches[1]);
    expect(usePlayerStore.getState().playAt).toHaveBeenCalledWith(3);
    fireEvent.click(within(matches[0]).getByRole("button", { name: "从队列移除" }));
    expect(remove).toHaveBeenCalledWith(1);
  });

  it("定位当前曲清空筛选，Esc 先清词再收起，Ctrl+J 重新打开", () => {
    render(<QueuePanel />);
    const search = screen.getByRole("searchbox");
    fireEvent.change(search, { target: { value: "不存在" } });
    expect(screen.getByText("没有匹配的歌曲")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "定位当前播放" }));
    expect(row("A").getAttribute("aria-current")).toBe("true");
    fireEvent.change(search, { target: { value: "不存在" } });
    fireEvent.keyDown(search, { key: "Escape" });
    expect(row("A")).toBeTruthy();
    fireEvent.keyDown(search, { key: "Escape" });
    expect(usePlayerStore.getState().queueOpen).toBe(false);
    fireEvent.keyDown(window, { key: "j", ctrlKey: true });
    expect(screen.getByRole("searchbox")).toBeTruthy();
  });
});

describe("播放队列：选择快照", () => {
  it.each([
    ["同长度重排", [QUEUE[1], QUEUE[0], QUEUE[2]]],
    ["同长度替换", [{ ...QUEUE[0], id: "other" }, QUEUE[1], QUEUE[2]]],
    ["同 ID 换源", [{ ...QUEUE[0], platform: "qq" }, QUEUE[1], QUEUE[2]]],
    ["队列缩短", [QUEUE[0], QUEUE[1]]],
  ])("%s 后清空旧下标，不删除新位置的曲目", (_name, queue) => {
    const remove = vi.spyOn(ipc, "queueRemoveIndices");
    render(<QueuePanel />);
    selectRow();
    expect(row("A").getAttribute("aria-pressed")).toBe("true");

    act(() => usePlayerStore.setState({ queue }));
    const button = screen.getByRole("button", { name: "删除已选（0）" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(button);
    expect(remove).not.toHaveBeenCalled();
  });

  it("稳定身份与顺序的元数据刷新保留选择，并删除原行下标", async () => {
    const remove = vi.spyOn(ipc, "queueRemoveIndices").mockResolvedValue(undefined);
    render(<QueuePanel />);
    selectRow("B");

    act(() => usePlayerStore.setState({
      queue: QUEUE.map((track) => ({ ...track, singer: "Updated singer", picUrl: "updated" })),
    }));
    expect(row("B").getAttribute("aria-pressed")).toBe("true");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "删除已选（1）" }));
    });
    expect(remove).toHaveBeenCalledWith([1]);
  });

  it("相同身份的重复条目遇到新队列快照时保守清空选择", () => {
    const duplicates = [QUEUE[0], { ...QUEUE[0], title: "A duplicate" }, QUEUE[2]];
    usePlayerStore.setState({ queue: duplicates });
    render(<QueuePanel />);
    selectRow("A duplicate");

    act(() => usePlayerStore.setState({ queue: [...duplicates] }));
    expect((screen.getByRole("button", { name: "删除已选（0）" }) as HTMLButtonElement).disabled).toBe(true);
    expect(row("A duplicate").getAttribute("aria-pressed")).toBe("false");
  });

  it("关闭后重新打开不会恢复旧选择", () => {
    render(<QueuePanel />);
    selectRow();
    act(() => usePlayerStore.setState({ queueOpen: false }));
    act(() => usePlayerStore.setState({ queueOpen: true }));
    fireEvent.click(screen.getByRole("button", { name: "批量管理" }));
    expect(screen.getByRole("button", { name: "删除已选（0）" })).toBeTruthy();
  });
});

describe("播放队列：键盘范围与按钮语义", () => {
  it.each(["Enter", " "])("行内按钮的 %s 不被父行拦截或触发播放", (key) => {
    const move = vi.spyOn(ipc, "queueMove");
    render(<QueuePanel />);
    const button = within(row("B")).getByRole("button", { name: "下一首播放" });
    button.focus();
    // dispatchEvent 返回 true 表示行没有 preventDefault，原生按钮可继续合成 click。
    expect(fireEvent.keyDown(button, { key })).toBe(true);
    fireEvent.click(button, { detail: 0 });
    expect(move).toHaveBeenCalledWith(1, 1);
    expect(usePlayerStore.getState().playAt).not.toHaveBeenCalled();
  });

  it.each(["Enter", " "])("聚焦行的 %s 仍播放该行", (key) => {
    render(<QueuePanel />);
    row("C").focus();
    expect(fireEvent.keyDown(row("C"), { key })).toBe(false);
    expect(usePlayerStore.getState().playAt).toHaveBeenCalledWith(2);
  });

  it.each(["ctrlKey", "metaKey"])("聚焦行的 %s+A 全选，Enter 切换选择，Escape 退出", (modifier) => {
    render(<QueuePanel />);
    row("B").focus();
    expect(fireEvent.keyDown(row("B"), { key: "a", [modifier]: true })).toBe(false);
    expect(screen.getByRole("button", { name: "删除已选（3）" })).toBeTruthy();
    fireEvent.keyDown(row("B"), { key: "Enter" });
    expect(screen.getByRole("button", { name: "删除已选（2）" })).toBeTruthy();
    expect(usePlayerStore.getState().playAt).not.toHaveBeenCalled();
    fireEvent.keyDown(row("B"), { key: "Escape" });
    expect(screen.getByRole("button", { name: "批量管理" })).toBeTruthy();
    expect(row("B").hasAttribute("aria-pressed")).toBe(false);
  });

  it("窗口和行内/页头按钮的快捷键不改变选择", () => {
    render(<QueuePanel />);
    const inner = within(row("A")).getByRole("button", { name: "从队列移除" });
    inner.focus();
    expect(fireEvent.keyDown(inner, { key: "a", ctrlKey: true })).toBe(true);
    expect(fireEvent.keyDown(window, { key: "a", metaKey: true })).toBe(true);
    expect(screen.queryByRole("button", { name: "删除已选（3）" })).toBeNull();

    selectRow();
    const header = screen.getByRole("button", { name: "全选" });
    header.focus();
    expect(fireEvent.keyDown(header, { key: "Escape" })).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByRole("button", { name: "删除已选（1）" })).toBeTruthy();
  });
});

describe("播放队列：当前播放定位", () => {
  it("长队列筛选后的键盘跳转和播放保留原下标，清除筛选能定位被隐藏的当前曲", async () => {
    const queue = Array.from({ length: 1479 }, (_, index) => ({
      ...QUEUE[0], id: String(index), title: `歌曲 ${index}`, singer: index % 2 === 0 ? "甲组" : "乙组",
    }));
    usePlayerStore.setState({ queue, queueIndex: 936 });
    render(<QueuePanel />);
    const locate = screen.getByRole("button", { name: "定位当前播放" });
    fireEvent.click(locate);
    expect(row("歌曲 936").getAttribute("aria-current")).toBe("true");
    const search = screen.getByRole("searchbox") as HTMLInputElement;
    fireEvent.change(search, { target: { value: "乙组" } });
    expect(screen.getByText("739 / 1479")).toBeTruthy();
    expect(screen.queryByText("歌曲 936")).toBeNull();
    fireEvent.keyDown(row("歌曲 1"), { key: "End" });
    expect(document.activeElement).toBe(row("歌曲 1477"));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(row("歌曲 1475"));
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    expect(usePlayerStore.getState().playAt).toHaveBeenCalledWith(1475);
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(document.activeElement).toBe(row("歌曲 1"));
    fireEvent.click(locate);
    expect(search.value).toBe("");
    await screen.findByText("歌曲 936");
    expect(row("歌曲 936").getAttribute("aria-current")).toBe("true");
  });

  it("1479 首队列能定位未挂载的当前行，键盘跳到末尾也按原下标播放", () => {
    const queue = Array.from({ length: 1479 }, (_, index) => ({ ...QUEUE[0], id: String(index), title: `歌曲 ${index}` }));
    usePlayerStore.setState({ queue, queueIndex: 936 });
    const { container } = render(<QueuePanel />);
    expect(container.querySelectorAll("[data-queue-index]").length).toBeLessThan(50);
    fireEvent.click(screen.getByRole("button", { name: "定位当前播放" }));
    expect(row("歌曲 936").getAttribute("aria-current")).toBe("true");
    fireEvent.keyDown(row("歌曲 936"), { key: "End" });
    expect(document.activeElement).toBe(row("歌曲 1478"));
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    expect(usePlayerStore.getState().playAt).toHaveBeenCalledWith(1478);
    fireEvent.keyDown(row("歌曲 1478"), { key: "Home" });
    expect(document.activeElement).toBe(row("歌曲 0"));
  });

  it("打开时当前曲目尚未同步：同步后定位一次，不打断后续手动浏览", () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});
    usePlayerStore.setState({ queueIndex: null, state: null });
    const { container } = render(<QueuePanel />);
    const list = container.querySelector(".overflow-y-auto") as HTMLElement;
    list.scrollTop = 25;

    act(() => usePlayerStore.setState({
      queueIndex: null,
      state: {
        ...initialPlaybackState,
        trackId: "c",
        sourceId: "wy",
        track: QUEUE[2],
      },
    }));

    const currentRow = row("C");
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue({ top: 100 } as DOMRect);
    vi.spyOn(currentRow, "getBoundingClientRect").mockReturnValue({ top: 300 } as DOMRect);
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 100 });
    Object.defineProperty(currentRow, "clientHeight", { configurable: true, value: 20 });
    act(() => {
      while (frames.length > 0) frames.shift()?.(0);
    });
    expect(list.scrollTop).toBe(185);

    list.scrollTop = 215;
    act(() => usePlayerStore.setState({
      queueIndex: null,
      state: {
        ...initialPlaybackState,
        trackId: "a",
        sourceId: "wy",
        track: QUEUE[0],
      },
    }));
    expect(list.scrollTop).toBe(215);
  });

  it.each([null, -1, 100, 1.5])("下标 %s 无效时按 platform + id 定位并滚动当前行", (queueIndex) => {
    const first = { ...QUEUE[0], id: "same", title: "Wrong platform", platform: "wy" };
    const current = { ...QUEUE[1], id: "same", title: "Current", platform: "qq" };
    usePlayerStore.setState({
      queue: [first, current, QUEUE[2]],
      queueIndex,
      state: { ...initialPlaybackState, trackId: "same", sourceId: "qq", track: current },
    });
    render(<QueuePanel />);
    expect(row("Wrong platform").hasAttribute("aria-current")).toBe(false);
    expect(row("Current").getAttribute("aria-current")).toBe("true");

    const currentRow = row("Current");
    const list = currentRow.parentElement as HTMLElement;
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue({ top: 100 } as DOMRect);
    vi.spyOn(currentRow, "getBoundingClientRect").mockReturnValue({ top: 300 } as DOMRect);
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 100 });
    Object.defineProperty(currentRow, "clientHeight", { configurable: true, value: 20 });
    list.scrollTop = 25;
    fireEvent.click(screen.getByRole("button", { name: "定位当前播放" }));
    expect(list.scrollTop).toBe(185);
    expect(usePlayerStore.getState().playAt).not.toHaveBeenCalled();
  });

  it("优先使用快照曲目的原平台，换源播放地址不改变队列身份", () => {
    const current = { ...QUEUE[1], id: "same", platform: "qq" };
    usePlayerStore.setState({
      queue: [{ ...QUEUE[0], id: "same" }, current],
      queueIndex: null,
      state: { ...initialPlaybackState, trackId: "same", sourceId: "wy", track: current },
    });
    render(<QueuePanel />);
    expect(row("B").getAttribute("aria-current")).toBe("true");
  });

  it("缺少冗余 track 时使用 sourceId，合法引擎下标仍优先", () => {
    usePlayerStore.setState({
      queueIndex: null,
      state: { ...initialPlaybackState, trackId: "b", sourceId: "wy", track: null },
    });
    render(<QueuePanel />);
    expect(row("B").getAttribute("aria-current")).toBe("true");
    act(() => usePlayerStore.setState({ queueIndex: 2 }));
    expect(row("C").getAttribute("aria-current")).toBe("true");
  });

  it("只有跨平台同 ID 时不高亮、禁用定位且不提供清空后续", () => {
    usePlayerStore.setState({
      queueIndex: 100,
      state: { ...initialPlaybackState, trackId: "a", sourceId: "qq", track: null },
    });
    render(<QueuePanel />);
    expect(document.querySelector("[aria-current]")).toBeNull();
    expect((screen.getByRole("button", { name: "定位当前播放" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "清空后续" })).toBeNull();
  });
});

describe("播放队列：下一首播放边界", () => {
  it.each([
    ["当前曲之前", 1, "A", ["B", "A", "C"]],
    ["当前曲之后", 0, "C", ["A", "C", "B"]],
    ["已经是下一首", 0, "B", ["A", "B", "C"]],
    ["当前曲本身", 1, "B", ["A", "B", "C"]],
    ["没有当前曲", null, "C", ["C", "A", "B"]],
    ["当前曲位于末尾", 2, "A", ["B", "C", "A"]],
  ] as const)("%s：按引擎移除后插入语义排到正确位置", (_name, queueIndex, title, expected) => {
    const backendQueue = [...QUEUE];
    const move = vi.spyOn(ipc, "queueMove").mockImplementation(async (from, to) => {
      const [track] = backendQueue.splice(from, 1);
      backendQueue.splice(to, 0, track);
    });
    usePlayerStore.setState({ queueIndex });
    render(<QueuePanel />);

    const button = within(row(title)).getByRole("button", { name: "下一首播放" }) as HTMLButtonElement;
    const current = queueIndex === null ? null : QUEUE[queueIndex];
    expect(button.disabled).toBe(current?.title === title);
    fireEvent.click(button);

    expect(backendQueue.map((track) => track.title)).toEqual(expected);
    expect(usePlayerStore.getState().playAt).not.toHaveBeenCalled();
    if (current?.title === title) {
      expect(move).not.toHaveBeenCalled();
    } else {
      expect(move).toHaveBeenCalledTimes(1);
      const nextIndex = current ? backendQueue.indexOf(current) + 1 : 0;
      expect(backendQueue[nextIndex].title).toBe(title);
    }
  });
});

describe("播放队列：行内错误反馈", () => {
  it.each([
    ["下一首播放", "queueMove", "下一首播放失败：offline"],
    ["从队列移除", "queueRemoveAt", "从队列移除失败：offline"],
  ] as const)("%s 的拒绝通过日志和 toast 反馈", async (label, method, message) => {
    vi.spyOn(ipc, method).mockRejectedValue(new Error("offline"));
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const errorToast = vi.spyOn(toast, "toastError").mockImplementation(() => {});
    render(<QueuePanel />);
    await act(async () => {
      fireEvent.click(within(row("C")).getByRole("button", { name: label }));
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("[queue]"), expect.any(Error));
    expect(errorToast).toHaveBeenCalledWith(message);
    expect(usePlayerStore.getState().playAt).not.toHaveBeenCalled();
  });
});

describe("播放队列：全选图标反映当前状态", () => {
  function selectAllButton(): HTMLElement {
    return screen.getByRole("button", { name: /^(全选|全不选)$/ });
  }

  it("没选是空方框、选一部分是半选、全选是勾选方框", () => {
    render(<QueuePanel />);
    fireEvent.click(screen.getByRole("button", { name: "批量管理" }));
    // 刚进批量管理：0/3 → 空方框
    expect(selectAllButton().querySelector(".lucide-square")).toBeTruthy();
    expect(selectAllButton().querySelector(".lucide-square-check-big")).toBeNull();

    // 全选 3/3 → 勾选方框（图标说的是当前状态，不是「点了会变成什么」）
    fireEvent.click(selectAllButton());
    expect(screen.getByRole("button", { name: "全不选" })).toBeTruthy();
    expect(selectAllButton().querySelector(".lucide-square-check-big")).toBeTruthy();
    expect(selectAllButton().querySelector(".lucide-square")).toBeNull();

    // 取消一行 2/3 → 半选方框
    fireEvent.click(row("A"));
    expect(screen.getByRole("button", { name: "全选" })).toBeTruthy();
    expect(selectAllButton().querySelector(".lucide-square-minus")).toBeTruthy();
  });
});

describe("queue panel converging locate", () => {
  it("re-centers across frames when layout shifts after jumping in a large list", () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});

    usePlayerStore.setState({ queueIndex: 2 });
    const { container } = render(<QueuePanel />);
    const list = container.querySelector(".overflow-y-auto") as HTMLElement;
    const currentRow = row("C");

    let targetContentTop = 12000;
    let currentScrollHeight = 20000;
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 400 });
    Object.defineProperty(list, "scrollHeight", {
      configurable: true,
      get: () => currentScrollHeight,
    });
    Object.defineProperty(currentRow, "clientHeight", { configurable: true, value: 52 });
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue({ top: 100 } as DOMRect);
    vi.spyOn(currentRow, "getBoundingClientRect").mockImplementation(() => {
      if (list.scrollTop > 10000 && targetContentTop === 12000) {
        targetContentTop = 13600;
        currentScrollHeight = 21600;
      } else if (list.scrollTop > 13000 && targetContentTop === 13600) {
        targetContentTop = 13920;
        currentScrollHeight = 21920;
      }
      return { top: 100 + (targetContentTop - list.scrollTop) } as DOMRect;
    });

    list.scrollTop = 0;
    act(() => {
      while (frames.length > 0) frames.shift()?.(0);
    });
    expect(list.scrollTop).toBe(13920 - (400 - 52) / 2);
  });

  it("cancels in-flight locate when the user scrolls the queue list", () => {
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      const frameId = nextFrameId++;
      frames.set(frameId, callback);
      return frameId;
    });
    vi.stubGlobal("cancelAnimationFrame", (frameId: number) => {
      frames.delete(frameId);
    });

    usePlayerStore.setState({ queueIndex: 2 });
    const { container } = render(<QueuePanel />);
    const list = container.querySelector(".overflow-y-auto") as HTMLElement;
    const currentRow = row("C");
    frames.clear();

    Object.defineProperty(list, "clientHeight", { configurable: true, value: 400 });
    Object.defineProperty(list, "scrollHeight", { configurable: true, value: 30000 });
    Object.defineProperty(currentRow, "clientHeight", { configurable: true, value: 52 });
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue({ top: 100 } as DOMRect);
    vi.spyOn(currentRow, "getBoundingClientRect").mockImplementation(
      () => ({ top: 100 + (15000 - list.scrollTop) }) as DOMRect,
    );

    list.scrollTop = 0;
    fireEvent.click(screen.getByRole("button", { name: "定位当前播放" }));
    expect(frames.size).toBe(1);

    fireEvent.wheel(list, { deltaY: 120 });
    expect(frames.size).toBe(0);
  });
});

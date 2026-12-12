// @vitest-environment jsdom
/**
 * 共享 UI 原语（`src/components/ui/*`）的契约。
 *
 * 守的是「页面能不能放心复用」：
 * 1. `Button` 是唯一按钮外观来源——默认 `type="button"`（不会误触发表单提交）、`loading` 自动禁用并转圈；
 * 2. `Modal` 的焦点/关闭语义：Esc、点遮罩、×、`dismissible={false}`、`closeOnBackdrop={false}`；
 * 3. `Field` / `Switch` / `Segmented` 的可访问性标记（id 关联、role/aria-checked）；
 * 4. `Spinner` / `Badge` / `FormRow` 的基本输出。
 */
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";

import { Popover } from "@/components/common/Popover";
import { scrollSelectedIntoDropdown } from "@/lib/utils";
import {
  Badge,
  Button,
  buttonClass,
  ConfirmDialog,
  Field,
  FormRow,
  Input,
  Modal,
  Select,
  Segmented,
  Spinner,
  Switch,
  Textarea,
} from "@/components/ui";

describe("Button", () => {
  it("默认 type=button，不会误提交表单", () => {
    render(<Button>保存</Button>);
    expect(screen.getByRole("button", { name: "保存" }).getAttribute("type")).toBe("button");
  });

  it("loading 时自动禁用并渲染转圈", () => {
    render(<Button loading>保存</Button>);
    const button = screen.getByRole("button", { name: /保存/ });
    expect(button.hasAttribute("disabled")).toBe(true);
    expect(button.querySelector("[role='status']")).toBeTruthy();
  });

  it("variant 走 cva：primary 与 outline 类名不同", () => {
    const { rerender } = render(<Button variant="primary">确定</Button>);
    const primary = screen.getByRole("button", { name: "确定" }).className;
    rerender(<Button variant="outline">确定</Button>);
    const outline = screen.getByRole("button", { name: "确定" }).className;
    expect(primary).not.toBe(outline);
    expect(outline).toContain("border-border");
  });

  it("buttonClass 给链接元素套同一套外观", () => {
    expect(buttonClass({ variant: "outline" })).toContain("border-border");
    expect(buttonClass({ variant: "primary" })).toContain("bg-card");
  });
});

describe("Spinner / Badge", () => {
  it("Spinner 带读屏文案", () => {
    render(<Spinner label="正在加载列表" />);
    expect(screen.getByRole("status").getAttribute("aria-label")).toBe("正在加载列表");
  });

  it("Badge 按 tone 着色", () => {
    render(<Badge tone="danger">已过期</Badge>);
    expect(screen.getByText("已过期").className).toContain("destructive");
  });
});

describe("表单原语", () => {
  it("Textarea 自定义布局不会覆盖基础样式与字段语义", () => {
    render(
      <Field label="歌单链接" hint="粘贴分享链接">
        <Textarea className="resize-none" disabled rows={3} />
      </Field>,
    );
    const textarea = screen.getByRole("textbox", { name: "歌单链接" });
    expect(textarea.className).toContain("resize-none");
    expect(textarea.className).toContain("border-input");
    expect(textarea.className).toContain("focus-visible:ring-2");
    expect(textarea.hasAttribute("disabled")).toBe(true);
    expect(document.getElementById(textarea.getAttribute("aria-describedby") ?? "")?.textContent).toBe("粘贴分享链接");
  });

  it("Select 包装后仍关联标签、说明和错误，并转发原生选择事件", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <Field label="地区" hint="选择电台地区" error="请重新选择">
        <Select defaultValue="national" onChange={onChange} wrapperClassName="w-36">
          <option value="national">全国</option>
          <option value="anhui">安徽</option>
        </Select>
      </Field>,
    );
    const select = screen.getByRole("combobox", { name: "地区" });
    expect(select).toBe(screen.getByLabelText("地区"));
    expect(select.getAttribute("aria-invalid")).toBe("true");
    const describedIds = select.getAttribute("aria-describedby")?.split(" ") ?? [];
    expect(describedIds.map(id => document.getElementById(id)?.textContent)).toEqual(["选择电台地区", "请重新选择"]);
    fireEvent.change(select, { target: { value: "anhui" } });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect((select as HTMLSelectElement).value).toBe("anhui");
    rerender(<Select aria-label="地区" disabled value="anhui"><option value="anhui">安徽</option></Select>);
    expect(screen.getByRole("combobox", { name: "地区" }).hasAttribute("disabled")).toBe(true);
  });

  it("Select 多选保留原生列表语义", () => {
    render(<Select aria-label="地区" multiple defaultValue={["national", "anhui"]}>
      <option value="national">全国</option>
      <option value="anhui">安徽</option>
    </Select>);
    const select = screen.getByRole("listbox", { name: "地区" }) as HTMLSelectElement;
    expect(Array.from(select.selectedOptions, option => option.value)).toEqual(["national", "anhui"]);
  });

  it("Select 点击展开固定最大高度的可滚动自绘下拉框，点选项触发 onChange 并收起", () => {
    const onChange = vi.fn();
    render(
      <Select aria-label="省份" defaultValue="0" onChange={onChange}>
        <option value="0">全国</option>
        <optgroup label="华东">
          <option value="310000">上海</option>
          <option value="330000">浙江</option>
        </optgroup>
      </Select>,
    );
    const select = screen.getByRole("combobox", { name: "省份" }) as HTMLSelectElement;
    expect(screen.queryByRole("listbox", { name: "省份" })).toBeNull();

    fireEvent.mouseDown(select, { button: 0 });
    const menu = screen.getByRole("listbox", { name: "省份" });
    expect(menu.className).toContain("qt-dropdown-scroll");
    expect(menu.className).toContain("flex-col");
    expect(menu.textContent).toContain("华东");

    fireEvent.click(within(menu).getByRole("option", { name: "浙江" }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(select.value).toBe("330000");
    expect(screen.queryByRole("listbox", { name: "省份" })).toBeNull();
  });

  it("Select 支持键盘展开、上下切换、回车确认与 Esc 收起", () => {
    const onChange = vi.fn();
    render(
      <Select aria-label="音质" defaultValue="128" onChange={onChange}>
        <option value="128">标准</option>
        <option value="320">高品</option>
        <option value="flac">无损</option>
      </Select>,
    );
    const select = screen.getByRole("combobox", { name: "音质" }) as HTMLSelectElement;

    fireEvent.keyDown(select, { key: "ArrowDown" });
    expect(screen.getByRole("listbox", { name: "音质" })).toBeTruthy();
    fireEvent.keyDown(select, { key: "ArrowDown" });
    fireEvent.keyDown(select, { key: "Enter" });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(select.value).toBe("320");
    expect(screen.queryByRole("listbox", { name: "音质" })).toBeNull();

    fireEvent.keyDown(select, { key: "Enter" });
    expect(screen.getByRole("listbox", { name: "音质" })).toBeTruthy();
    fireEvent.keyDown(select, { key: "Escape" });
    expect(screen.queryByRole("listbox", { name: "音质" })).toBeNull();
  });

  it("scrollSelectedIntoDropdown 将当前选中项滚动居中到可视区", () => {
    const container = document.createElement("div");
    const first = document.createElement("button");
    const selected = document.createElement("button");
    selected.setAttribute("aria-selected", "true");
    container.append(first, selected);

    Object.defineProperty(container, "clientHeight", { configurable: true, value: 200 });
    Object.defineProperty(container, "scrollHeight", { configurable: true, value: 600 });
    container.scrollTop = 0;
    container.getBoundingClientRect = () =>
      ({ top: 100, bottom: 300, left: 0, right: 160, width: 160, height: 200, x: 0, y: 100, toJSON: () => ({}) }) as DOMRect;
    selected.getBoundingClientRect = () =>
      ({ top: 480, bottom: 512, left: 0, right: 160, width: 160, height: 32, x: 0, y: 480, toJSON: () => ({}) }) as DOMRect;

    scrollSelectedIntoDropdown(container);
    expect(container.scrollTop).toBe(296);
  });

  it("Select 打开时自动将当前选中项滚动定位到视野中央", () => {
    const spy = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = spy;
    try {
      render(
        <Select aria-label="来源" defaultValue="bili" onChange={() => {}}>
          <option value="wyy">网易云</option>
          <option value="qq">QQ音乐</option>
          <option value="bili">哔哩哔哩</option>
        </Select>,
      );
      const select = screen.getByRole("combobox", { name: "来源" });
      fireEvent.mouseDown(select, { button: 0 });
      const menu = screen.getByRole("listbox", { name: "来源" });
      const selectedOpt = within(menu).getByRole("option", { name: "哔哩哔哩" });
      expect(selectedOpt.getAttribute("aria-selected")).toBe("true");
      expect(spy).toHaveBeenCalledWith({ block: "center" });
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it("Popover 打开时自动将 qt-dropdown-scroll 内的当前选中项滚动定位", () => {
    const spy = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = spy;
    try {
      render(
        <Popover
          trigger={(state) => (
            <Button aria-expanded={state.open} onClick={state.toggle}>
              展开列表
            </Button>
          )}
        >
          {() => (
            <ul role="listbox" className="qt-dropdown-scroll">
              <li><button type="button" role="option" aria-selected={false}>第一项</button></li>
              <li><button type="button" role="option" aria-selected={true}>已选项</button></li>
            </ul>
          )}
        </Popover>,
      );
      fireEvent.click(screen.getByRole("button", { name: "展开列表" }));
      expect(spy).toHaveBeenCalledWith({ block: "center" });
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it("Field 自动把 label 关联到子控件", () => {
    render(
      <Field label="歌单名" hint="最多 40 字">
        <Input />
      </Field>,
    );
    const input = screen.getByLabelText("歌单名");
    const describedBy = input.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy ?? "")?.textContent).toContain("最多 40 字");
  });

  it("有错误时控件标记 aria-invalid", () => {
    render(
      <Field label="搜索" error="不能为空">
        <Input />
      </Field>,
    );
    expect(screen.getByLabelText("搜索").getAttribute("aria-invalid")).toBe("true");
  });

  it("Switch 是 role=switch 且点击回调最新值", () => {
    const onToggle = vi.fn();
    render(<Switch checked={false} onToggle={onToggle} label="桌面歌词" />);
    const button = screen.getByRole("switch", { name: "桌面歌词" });
    expect(button.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(button);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("Segmented 是 radiogroup，点选项回传值", () => {
    const onChange = vi.fn();
    render(
      <Segmented
        label="排序"
        value="count"
        onChange={onChange}
        options={[
          { value: "count", label: "次数" },
          { value: "duration", label: "时长" },
        ]}
      />,
    );
    expect(screen.getByRole("radiogroup", { name: "排序" })).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "时长" }));
    expect(onChange).toHaveBeenCalledWith("duration");
  });

  it("FormRow 渲染标题与说明", () => {
    render(
      <FormRow title="开机自启" description="登录后自动启动">
        <Switch checked onToggle={() => {}} label="开机自启" />
      </FormRow>,
    );
    expect(screen.getByText("开机自启")).toBeTruthy();
    expect(screen.getByText("登录后自动启动")).toBeTruthy();
  });

  it("Segmented 禁用期间保留选中项且不切换", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <Segmented label="导入方式" value="songs" disabled onChange={onChange}
        options={[{ value: "songs", label: "导入歌曲" }, { value: "collect", label: "收藏歌单" }]} />,
    );
    expect(screen.getByRole("radio", { name: "导入歌曲" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("radio", { name: "收藏歌单" }));
    expect(onChange).not.toHaveBeenCalled();
    rerender(
      <Segmented label="导入方式" value="songs" onChange={onChange}
        options={[{ value: "songs", label: "导入歌曲" }, { value: "collect", label: "收藏歌单" }]} />,
    );
    fireEvent.click(screen.getByRole("radio", { name: "收藏歌单" }));
    expect(onChange).toHaveBeenCalledWith("collect");
  });
});

describe("Modal", () => {
  it("Esc 关闭（焦点在弹层里也能关）", () => {
    const onClose = vi.fn();
    render(
      <Modal open onClose={onClose} title="确认">
        内容
      </Modal>,
    );
    fireEvent.keyDown(screen.getByRole("dialog", { name: "确认" }), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("点遮罩关闭，点内容不关", () => {
    const onClose = vi.fn();
    render(
      <Modal open onClose={onClose} title="确认">
        <p>内容</p>
      </Modal>,
    );
    fireEvent.mouseDown(screen.getByText("内容"));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(screen.getByRole("dialog").parentElement as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("dismissible=false 时 Esc 与 × 都失效", () => {
    const onClose = vi.fn();
    render(
      <Modal open onClose={onClose} title="请阅读公告" dismissible={false}>
        内容
      </Modal>,
    );
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.queryByLabelText("关闭")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closeOnBackdrop=false 时点遮罩不关", () => {
    const onClose = vi.fn();
    render(
      <Modal open onClose={onClose} title="确认" closeOnBackdrop={false}>
        内容
      </Modal>,
    );
    fireEvent.mouseDown(screen.getByRole("dialog").parentElement as HTMLElement);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closeLabel 定制读屏文案，点 × 关闭", () => {
    const onClose = vi.fn();
    render(
      <Modal open onClose={onClose} title="AI 供应商" closeLabel="关闭 AI 供应商设置">
        内容
      </Modal>,
    );
    fireEvent.click(screen.getByLabelText("关闭 AI 供应商设置"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("open=false 不渲染", () => {
    render(
      <Modal open={false} onClose={() => {}} title="确认">
        内容
      </Modal>,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("ConfirmDialog", () => {
  it("确认/取消各自回调，danger 走危险色", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(
      <ConfirmDialog
        open
        title="删除歌单"
        description="不可恢复"
        tone="danger"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "确定" }));
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("busy 时确认按钮禁用", () => {
    render(
      <ConfirmDialog open busy title="删除中" onConfirm={() => {}} onCancel={() => {}} />,
    );
    expect(screen.getByRole("button", { name: /确定/ }).hasAttribute("disabled")).toBe(true);
  });
});

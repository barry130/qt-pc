import { useState } from "react";
import { errMsg } from "@/lib/utils";
import * as ipc from "@/services/ipc";
import { toastError, toastSuccess } from "@/stores/toast";
import { BackButton } from "@/components/layout/BackButton";
import { Button, Field, Input, PageHeader, Segmented, Textarea } from "@/components/ui";

/**
 * 意见反馈提交页（路由 /feedback/submit，入口在反馈列表页右上「写反馈」）。
 * 提交走 Astral 后端（`astral_submit_feedback`），未登录时命令会报错，这里如实提示。
 * 类型值 = 后端 Feedback 实体的枚举常量（TYPE_ISSUE / TYPE_REQUEST），
 * 后端 normalizeType 只认这两个，其他值一律 320「非法类型」。
 */
const KINDS = [
  { value: "issue", label: "问题反馈" },
  { value: "request", label: "功能建议" },
] as const;

export function FeedbackSubmitPage(): React.JSX.Element {
  const [kind, setKind] = useState<string>("issue");
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [contact, setContact] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (): Promise<void> => {
    setError(null);
    if (!title.trim() || !content.trim()) {
      // 表单没填完的校验留在表单里（用户要照着改），提交结果走右上角 Toast
      setError("标题和内容不能为空");
      return;
    }
    setSubmitting(true);
    try {
      await ipc.astralSubmitFeedback(kind, title.trim(), content.trim(), contact.trim());
      toastSuccess("感谢反馈，已提交成功");
      setTitle("");
      setContent("");
      setContact("");
    } catch (err) {
      toastError(`提交失败：${errMsg(err)}`);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="h-full min-w-0 overflow-y-auto px-6 pb-6">
      <PageHeader className="px-0" title={<span className="flex items-center gap-2"><BackButton />意见反馈</span>} />

      <div className="max-w-xl space-y-5 rounded-xl border border-border/55 bg-foreground/[0.02] p-5 dark:bg-foreground/[0.035] codex:border-border/60 codex:bg-card">
        <div>
          <div className="mb-1 text-xs text-muted-foreground">反馈类型</div>
          <Segmented label="反馈类型" value={kind} options={[...KINDS]} onChange={setKind} />
        </div>

        <Field label="标题">
          <Input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="一句话描述"
            controlSize="md"
          />
        </Field>

        <Field label="详细描述">
          <Textarea
            value={content}
            onChange={(e) => setContent(e.target.value)}
            rows={6}
            placeholder="复现步骤、期望结果等"
            className="text-sm"
          />
        </Field>

        <Field label="联系方式（选填）">
          <Input
            value={contact}
            onChange={(e) => setContact(e.target.value)}
            placeholder="邮箱 / QQ，方便回访"
            controlSize="md"
          />
        </Field>

        {error && (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {error}
          </div>
        )}

        <Button
          variant="primary"
          size="md"
          onClick={() => void submit()}
          loading={submitting}
        >
          {submitting ? "提交中…" : "提交反馈"}
        </Button>
      </div>
    </div>
  );
}

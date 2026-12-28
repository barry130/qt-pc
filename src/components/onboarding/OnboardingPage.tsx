import { useEffect, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { Check, Disc3, FolderPlus } from "lucide-react";
import * as ipc from "@/services/ipc";
import { useMusicSourceStore } from "@/stores/musicSource";
import { useListPreferences } from "@/stores/listPreferences";
import { useSourceRegistryStore } from "@/stores/sourceRegistry";
import { Button } from "@/components/ui";
import { CONTROL_TRACK } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** 引导完成标记（settings 表 key，DESIGN §12 首次启动引导）。
 *  真正的定义在 `@/lib/storageKeys`：AppShell 也要用它，而 AppShell 静态 import
 *  本页面会让整页引导流程被绑进主 chunk、页面懒加载失效。这里保留转出以兼容旧引用。 */
export { ONBOARDING_KEY } from "@/lib/storageKeys";
import { ONBOARDING_KEY } from "@/lib/storageKeys";

/** 在线源卡片文案：清单（名称）来自音源插件注册表，引导只补充统一的说明 */
const ONLINE_SOURCE_DESC = "在线音乐源，可搜索、听歌单";

/**
 * 首次启动引导（路由 /onboarding）。
 * 三步：认识轻听 → 选默认音乐来源（本地推荐） → 完成（可顺手去加本地音乐）。
 * 完成后写 settings.onboarded，下次启动不再进（AppShell 负责判断）。
 */
export function OnboardingPage(): React.JSX.Element {
  const navigate = useNavigate();
  const activeSourceId = useMusicSourceStore((s) => s.activeSourceId);
  const setActiveSource = useMusicSourceStore((s) => s.setActiveSource);
  // 在线音源卡片来自音源插件注册表（本地音乐固定第一张；引擎装载后自动出现）
  const onlineSources = useSourceRegistryStore((s) => s.sources);
  const ensureRegistry = useSourceRegistryStore((s) => s.ensure);

  const [step, setStep] = useState(0);
  const [saving, setSaving] = useState(false);
  const [mode, setMode] = useState<"local" | "online" | "both" | "later">("local");

  // 本地优先：引导只跑一次（settings.onboarded 门控），进来先把默认来源
  // 收敛到本地音乐；在线音源需要用户在引导里主动选择才切换。
  useEffect(() => {
    setActiveSource("local");
    void ensureRegistry();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const finish = async (): Promise<void> => {
    setSaving(true);
    try {
      await ipc.setSetting(ONBOARDING_KEY, "1");
    } catch {
      // 标记没写上最多是下次再引导一次，不该卡住用户
    }
    useListPreferences.setState({ hideGuide: step > 0 && mode === "local" });
    if (step > 0 && (mode === "online" || mode === "both") && !onlineSources.length) {
      await navigate({ to: "/settings/$section", params: { section: "source-package" } });
    } else await navigate({ to: "/" });
    setSaving(false);
  };

  return (
    <div className="flex h-full flex-col overflow-y-auto px-6 py-8">
      <div className="mx-auto my-auto w-full max-w-md shrink-0">
        <div className="mb-6 flex justify-center gap-1.5">
          {[0, 1, 2].map((i) => (
            <span
              key={i}
              className={`h-1 w-10 rounded-full transition-colors ${
                i <= step ? "bg-primary" : "bg-secondary"
              }`}
            />
          ))}
        </div>

        {step === 0 && (
          <section className="text-center">
            <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-xl bg-primary/15">
              <Disc3 className="h-7 w-7 text-primary" />
            </div>
            <h1 className="mt-4 text-lg font-semibold">欢迎使用轻听</h1>
            <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
              一个安静的本地音乐播放器。先把电脑里的音乐收进曲库，
              也能按需安装音源插件扩展在线试听；不登录也可以使用。
            </p>
          </section>
        )}

        {step === 1 && (
          <section>
            <h1 className="text-center text-lg font-semibold">选择默认音乐来源</h1>
            <p className="mt-1 text-center text-xs text-muted-foreground">
              之后随时可以在发现页顶部切换
            </p>
            <div className={cn("mt-4 grid grid-cols-2 gap-2", CONTROL_TRACK)}>
              <Button
                variant="choice"
                selected={mode === "local"}
                onClick={() => { setMode("local"); setActiveSource("local"); }}
                className="relative col-span-2 h-auto items-start flex-col gap-0 p-3"
              >
                <div className="text-sm font-medium">本地音乐</div>
                <div className="mt-0.5 text-2xs text-muted-foreground">
                  播放自己电脑里的音乐（推荐）
                </div>
                {mode === "local" && (
                  <Check className="absolute right-2 top-2 h-3.5 w-3.5 text-primary" />
                )}
              </Button>
              {!onlineSources.length && <Button variant="choice" selected={mode === "online"} onClick={() => setMode("online")}>在线音乐</Button>}
              <Button variant="choice" selected={mode === "both"} onClick={() => { setMode("both"); setActiveSource(onlineSources[0]?.id ?? "local"); }}>本地与在线</Button>
              <Button variant="choice" selected={mode === "later"} onClick={() => { setMode("later"); setActiveSource("local"); }}>稍后配置</Button>
              {onlineSources.map((source) => {
                const active = mode === "online" && activeSourceId === source.id;
                return (
                  <Button
                    key={source.id}
                    variant="choice"
                    selected={active}
                    onClick={() => { setMode("online"); setActiveSource(source.id); }}
                    className="relative h-auto items-start flex-col gap-0 p-3"
                  >
                    <div className="text-sm font-medium">{source.name}</div>
                    <div className="mt-0.5 text-2xs text-muted-foreground">
                      {ONLINE_SOURCE_DESC}
                    </div>
                    {active && (
                      <Check className="absolute right-2 top-2 h-3.5 w-3.5 text-primary" />
                    )}
                  </Button>
                );
              })}
            </div>
            <p className="mt-3 text-center text-2xs leading-relaxed text-muted-foreground">
              在线音源需在「设置 → 插件中心」安装音源插件后可用，可以先选本地音乐，之后再装。
            </p>
          </section>
        )}

        {step === 2 && (mode === "local" || mode === "both") && (
          <section className="text-center">
            <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-xl bg-primary/15">
              <FolderPlus className="h-7 w-7 text-primary" />
            </div>
            <h1 className="mt-4 text-lg font-semibold">导入本地音乐</h1>
            <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
              在「音乐文件夹」里添加存放音乐的目录，轻听会把里面的音频文件
              读进本地曲库——这是使用轻听的第一步。这一步也可以之后再做。
            </p>
            <Button
              variant="link"
              onClick={async () => {
                await ipc.setSetting(ONBOARDING_KEY, "1").catch(() => {});
                useListPreferences.setState({ hideGuide: mode === "local" });
                await navigate({ to: "/library/folders" });
              }}
              className="mt-4"
            >
              现在就去添加
            </Button>
          </section>
        )}

        {step === 2 && mode !== "local" && <p className="mt-4 text-center text-sm text-muted-foreground">{mode === "later" ? "以后可在设置里安装音源插件，或在本地曲库添加文件夹。" : onlineSources.length ? "已选择在线音源，可以开始搜索音乐。" : "接下来将打开插件中心，选择想用的音乐平台即可搜索和试听。"}</p>}
        <div className="mt-8 flex items-center justify-between">
          <Button
            variant="ghost"
            size="md"
            onClick={() => setStep((current) => Math.max(0, current - 1))}
            disabled={step === 0}
          >
            上一步
          </Button>

          {step < 2 ? (
            <Button
              variant="primary"
              size="md"
              onClick={() => setStep((current) => current + 1)}
            >
              下一步
            </Button>
          ) : (
            <Button
              variant="primary"
              size="md"
              onClick={() => void finish()}
              loading={saving}
            >
              {saving ? "处理中…" : "开始使用"}
            </Button>
          )}
        </div>

        {step === 0 && (
          <Button
            variant="ghost"
            shape="block"
            onClick={() => void finish()}
            disabled={saving}
            className="mt-3"
          >
            跳过
          </Button>
        )}
      </div>
    </div>
  );
}

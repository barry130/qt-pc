import { PageContainer } from "@/components/layout/PageContainer";
import { EmptyState } from "@/components/ui";

/** M1 占位页：路由与导航先通，feature 内容在后续里程碑逐个落地 */
export function PlaceholderPage(props: {
  title: string;
  description?: string;
  hint?: string;
}): React.JSX.Element {
  return (
    <PageContainer title={props.title}>
      <div className="flex h-full min-h-40 items-center justify-center">
        <EmptyState
          title="该功能将在后续里程碑交付"
          description={props.description}
          action={props.hint ? <p className="font-mono text-xs text-muted-foreground">路由参数：{props.hint}</p> : undefined}
        />
      </div>
    </PageContainer>
  );
}

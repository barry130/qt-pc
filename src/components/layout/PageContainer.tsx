import { cn } from "@/lib/utils";
import { PageHeader } from "@/components/ui";

export function PageContainer(props: {
  title: string;
  /** 固定在标题下、滚动区外的头部行（如设置页的分节标签），不随内容滚动 */
  stickyHeader?: React.ReactNode;
  headerLayout?: "top" | "side";
  children?: React.ReactNode;
}): React.JSX.Element {
  return (
    <div className={cn(
      "flex h-full min-w-0 flex-col",
      props.headerLayout === "side" && "@min-[42rem]/workspace:grid @min-[42rem]/workspace:grid-cols-[11rem_minmax(0,1fr)] @min-[42rem]/workspace:grid-rows-[auto_minmax(0,1fr)]",
    )}>
      <PageHeader title={props.title} className={props.headerLayout === "side" ? "col-span-2" : undefined} />
      {props.stickyHeader != null && (
        <div className={cn("shrink-0 px-6", props.headerLayout === "side" && "@min-[42rem]/workspace:col-start-1 @min-[42rem]/workspace:row-start-2 @min-[42rem]/workspace:mb-6 @min-[42rem]/workspace:min-h-0 @min-[42rem]/workspace:overflow-y-auto @min-[42rem]/workspace:border-r @min-[42rem]/workspace:border-border/60 @min-[42rem]/workspace:pr-3")}>{props.stickyHeader}</div>
      )}
      {/* scrollbar-gutter 由 index.css 统一给所有纵向滚动容器加，这里不再单独写 */}
      <div className={cn("min-h-0 min-w-0 flex-1 overflow-y-auto px-6 pb-5", props.stickyHeader != null ? "pt-1" : "pt-2", props.headerLayout === "side" && "@min-[42rem]/workspace:col-start-2 @min-[42rem]/workspace:row-start-2 @min-[42rem]/workspace:pt-0")}>{props.children}</div>
    </div>
  );
}

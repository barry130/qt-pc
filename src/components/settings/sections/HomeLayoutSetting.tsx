import { useState } from "react";
import { ArrowDown, ArrowUp, LayoutDashboard } from "lucide-react";
import { Button, FormRow, Modal, Switch } from "@/components/ui";
import { useT } from "@/lib/i18n";
import { homeSectionIds, homeSections, useListPreferences } from "@/stores/listPreferences";

export function HomeLayoutSetting(): React.JSX.Element {
  const translate = useT();
  const [open, setOpen] = useState(false);
  const order = useListPreferences((prefs) => prefs.order);
  const hidden = useListPreferences((prefs) => prefs.hidden);
  const title = translate("discovery.customize");
  const close = () => setOpen(false);

  return (
    <FormRow title={title} description={translate("discovery.customizeHint")}>
      <Button variant="outline" icon={<LayoutDashboard className="size-4" />} aria-haspopup="dialog" onClick={() => setOpen(true)}>
        {title}
      </Button>
      <Modal open={open} onClose={close} title={title} size="md" bodyClassName="py-1" footerClassName="justify-between"
        footer={<>
          <Button variant="ghost" onClick={() => useListPreferences.setState({ order: homeSectionIds, hidden: [] })}>
            {translate("common.restoreDefault")}
          </Button>
          <Button variant="primary" onClick={close}>{translate("discovery.done")}</Button>
        </>}>
        <div className="divide-y divide-border/60">
          {order.map((section, index) => {
            const label = translate(homeSections[section]);
            const visible = !hidden.includes(section);
            return (
              <div key={section} className="flex items-center gap-2 py-2.5">
                <span className="min-w-0 flex-1 text-sm">{label}</span>
                {[-1, 1].map((step) => {
                  const Icon = step < 0 ? ArrowUp : ArrowDown;
                  const action = translate(step < 0 ? "discovery.moveUp" : "discovery.moveDown", { title: label });
                  return (
                    <Button key={step} variant="ghost" className="w-8 p-0" disabled={!order[index + step]}
                      title={action} aria-label={action} onClick={() => {
                        const next = [...order];
                        next.splice(index, 1);
                        next.splice(index + step, 0, section);
                        useListPreferences.setState({ order: next });
                      }}>
                      <Icon className="size-4" />
                    </Button>
                  );
                })}
                <Switch label={label} checked={visible} onToggle={() => useListPreferences.setState({
                  hidden: visible ? [...hidden, section] : hidden.filter((item) => item !== section),
                })} />
              </div>
            );
          })}
        </div>
      </Modal>
    </FormRow>
  );
}

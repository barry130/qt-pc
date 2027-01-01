import { memo, useEffect, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button, IconButton } from "@/components/ui";
import { useLocaleStore, useT } from "@/lib/i18n";

// Align to each local minute, including after the machine wakes up.
function useMinute() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    let timer: number;
    function tick() {
      window.clearTimeout(timer);
      const current = new Date();
      setNow(current);
      timer = window.setTimeout(tick, 60000 - current.getTime() % 60000);
    }
    tick();
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);
  return now;
}

function timeLabel(now: Date, locale: string, hour12: boolean) {
  return now.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", hourCycle: hour12 ? "h12" : "h23" });
}

export const IslandClock = memo(function IslandClock({ hour12 }: { hour12: boolean }) {
  const now = useMinute();
  const locale = useLocaleStore(s => s.locale);
  return (
    <time className="island-clock" dateTime={now.toISOString()}>
      <b>{timeLabel(now, locale, hour12)}</b>
      <span>{now.toLocaleDateString(locale, { month: "short", day: "numeric", weekday: "short" })}</span>
    </time>
  );
});

export const IslandCalendar = memo(function IslandCalendar({ sundayFirst, hour12 }: { sundayFirst: boolean; hour12: boolean }) {
  const tr = useT();
  const locale = useLocaleStore(s => s.locale);
  const now = useMinute();
  const [selected, setSelected] = useState<Date | null>(null);
  const month = selected ?? now;
  const year = month.getFullYear();
  const index = month.getMonth();
  const start = (new Date(year, index, 1).getDay() + (sundayFirst ? 0 : 6)) % 7;
  const length = new Date(year, index + 1, 0).getDate();
  const current = year === now.getFullYear() && index === now.getMonth();
  const weekdays = locale === "zh-CN" ? [..."日一二三四五六"] : ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
  if (!sundayFirst) weekdays.push(weekdays.shift()!);
  return (
    <section className="island-calendar" aria-label={tr("island.calendar")}>
      <div className="island-month">
        <strong aria-live="polite">{month.toLocaleDateString(locale, { year: "numeric", month: "long" })}</strong>
        <time dateTime={now.toISOString()}>
          {timeLabel(now, locale, hour12)}
        </time>
        <IconButton size="md" label={tr("island.prevMonth")} onClick={() => setSelected(new Date(year, index - 1, 1))}>
          <ChevronLeft />
        </IconButton>
        <Button variant="ghost" size="xs" onClick={() => setSelected(null)}>{tr("island.today")}</Button>
        <IconButton size="md" label={tr("island.nextMonth")} onClick={() => setSelected(new Date(year, index + 1, 1))}>
          <ChevronRight />
        </IconButton>
      </div>
      <div className="island-days" data-sunday-first={sundayFirst}>
        {weekdays.map(day => <b key={day}>{day}</b>)}
        {Array.from({ length: 42 }, (_, i) => {
          const day = i + 1 - start;
          const today = current && day === now.getDate();
          return (
            <span key={i} aria-current={today ? "date" : undefined}>
              {day > 0 && day <= length ? day : ""}
            </span>
          );
        })}
      </div>
    </section>
  );
});

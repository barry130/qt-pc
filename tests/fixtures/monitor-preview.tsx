import { createRoot } from "react-dom/client";
import "@/index.css";
import { IslandPreferences } from "@/components/settings/sections/IslandPreferences";
import { useLocaleStore } from "@/lib/i18n";

useLocaleStore.getState().setLocale("zh-CN");
if (location.search.includes("dark")) document.documentElement.classList.add("dark");
createRoot(document.getElementById("root")!).render(
  <main className="mx-auto max-w-3xl bg-background p-4 text-foreground sm:p-6">
    <IslandPreferences />
  </main>,
);

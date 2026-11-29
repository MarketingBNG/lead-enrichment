"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { signOut } from "next-auth/react";
import { BarChart3, CalendarCheck, GitBranch, PhoneCall, PauseCircle, ClipboardCheck, Home, Inbox, LayoutDashboard, ListTodo, LogOut, Menu, Monitor, Moon, Server, Sun, Users } from "lucide-react";
import { api, ApiError } from "./api";
import { href, useRoute } from "./router";
import type { Me, Role } from "./types";
import { ErrorBox, ShellSkeleton, toastError } from "./ui";
import { QueuePage } from "./views/Queue";
import { TodayPage } from "./views/Today";
import { ManagerTodayPage } from "./views/ManagerToday";
import { ReviewsPage } from "./views/Reviews";
import { HeldPage } from "./views/Held";
import { BriefPage } from "./views/Brief";
import { ManagerPage } from "./views/Manager";
import { OpsPage } from "./views/Ops";
import { UsersPage } from "./views/Users";
import { LeadsPage } from "./views/Leads";
import { OverviewPage } from "./views/Overview";
import { LeadDetailPage } from "./views/LeadDetail";
import { CallsPage } from "./views/Calls";
import { AllocationPage } from "./views/Allocation";
import { SalesReportPage } from "./views/SalesReport";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogDescription, DialogTitle, DialogTrigger, SheetContent } from "@/components/ui/dialog";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { TooltipProvider } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

type Theme = "light" | "dark" | "system";

function readTheme(): Theme {
  try {
    const t = localStorage.getItem("sos-theme");
    if (t === "light" || t === "dark" || t === "system") return t;
  } catch { /* storage unavailable */ }
  return "light";
}

function useTheme(): [Theme, (t: Theme) => void] {
  const [theme, setTheme] = useState<Theme>(readTheme);
  useEffect(() => {
    const root = document.documentElement;
    root.classList.remove("light", "dark");
    if (theme !== "system") root.classList.add(theme);
    try {
      localStorage.setItem("sos-theme", theme);
    } catch { /* ignore */ }
  }, [theme]);
  return [theme, setTheme];
}

interface NavItem { path: string; label: string; roles: Role[]; icon: typeof Inbox }
const NAV: NavItem[] = [
  { path: "/today", label: "Today", roles: ["salesperson", "manager", "ops_admin"], icon: CalendarCheck },
  { path: "/leads", label: "Leads", roles: ["salesperson", "manager", "ops_admin"], icon: Inbox },
  { path: "/overview", label: "Reports", roles: ["manager", "ops_admin"], icon: Home },
  { path: "/held", label: "Held leads", roles: ["manager", "ops_admin"], icon: PauseCircle },
  { path: "/calls", label: "My calls", roles: ["salesperson", "manager", "ops_admin"], icon: PhoneCall },
  { path: "/queue", label: "My Queue", roles: ["manager", "ops_admin"], icon: ListTodo },
  { path: "/reviews", label: "Reviews", roles: ["salesperson", "manager", "ops_admin"], icon: ClipboardCheck },
  { path: "/manager", label: "Manager", roles: ["manager", "ops_admin"], icon: LayoutDashboard },
  { path: "/allocation", label: "Allocation", roles: ["manager", "ops_admin"], icon: GitBranch },
  { path: "/sales-report", label: "Sales report", roles: ["manager", "ops_admin"], icon: BarChart3 },
  { path: "/ops", label: "Ops", roles: ["ops_admin"], icon: Server },
  { path: "/users", label: "Users", roles: ["ops_admin"], icon: Users },
];

const ROLE_LABEL: Record<Role, string> = { salesperson: "Salesperson", manager: "Manager", ops_admin: "Ops admin" };

/** Pending review count for the nav badge (same scope as the Reviews page list). */
function usePendingCount(me: Me | null | undefined, section: string): number | undefined {
  const [n, setN] = useState<number>();
  useEffect(() => {
    if (!me) return;
    let live = true;
    api.reviewCounts({ mine: me.role === "salesperson" })
      .then((r) => { if (live) setN(r.count); }, () => { if (live) setN(undefined); });
    return () => { live = false; };
  }, [me, section]);
  return n;
}

import { setZohoCrmBase } from "./zoho";

export function App() {
  const route = useRoute();
  const [theme, setTheme] = useTheme();
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [meError, setMeError] = useState<unknown>();
  const [menuOpen, setMenuOpen] = useState(false);
  const section = route.path[0] ?? (me && me.role !== "salesperson" ? "today" : "leads");
  const pending = usePendingCount(me, `${section}?${route.query.toString()}`);

  const loadMe = () => {
    setMeError(undefined);
    api.me().then((m) => { setZohoCrmBase(m.zohoCrmBase); setMe(m); }, (e) => {
      if (e instanceof ApiError && e.status === 401) setMe(null);
      else { setMe(null); setMeError(e); }
    });
  };
  useEffect(loadMe, []);
  useEffect(() => {
    if (me === null && !meError) window.location.replace("/login");
  }, [me, meError]);
  useEffect(() => { setMenuOpen(false); }, [section]);
  useEffect(() => {
    const root = document.documentElement;
    const kb = (e: KeyboardEvent) => { if (e.key === "Tab" || e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End") root.setAttribute("data-kb", ""); };
    const ptr = () => root.removeAttribute("data-kb");
    window.addEventListener("keydown", kb, true); window.addEventListener("pointerdown", ptr, true);
    return () => { window.removeEventListener("keydown", kb, true); window.removeEventListener("pointerdown", ptr, true); };
  }, []);

  if (me === undefined) return <ShellSkeleton label="Checking your session" />;
  if (me === null) {
    return meError
      ? <main className="mx-auto max-w-xl p-4">
          <ErrorBox error={meError instanceof ApiError && meError.status === 403 ? new Error((meError.body as { message?: string } | null)?.message ?? "Your Google account's domain isn't allowed.") : meError} />
          <Button variant="outline" onClick={() => void signOut({ callbackUrl: "/login" })}>Sign out and try another account</Button>
        </main>
      : <ShellSkeleton label="Redirecting to sign-in" />;
  }

  const allowed = (roles: Role[]) => roles.includes(me.role);

  let page: JSX.Element;
  switch (section) {
    case "overview":
      page = allowed(["manager", "ops_admin"]) ? <OverviewPage me={me} /> : <Forbidden />; break;
    case "leads": page = route.path[1] ? <LeadDetailPage id={route.path[1]} me={me} /> : <LeadsPage me={me} />; break;
    case "today": page = me.role === "salesperson" ? <TodayPage /> : <ManagerTodayPage />; break;
    case "queue": page = <QueuePage />; break;
    case "calls": page = <CallsPage />; break;
    case "allocation":
      page = allowed(["manager", "ops_admin"]) ? <AllocationPage /> : <Forbidden />; break;
    case "sales-report":
      page = allowed(["manager", "ops_admin"]) ? <SalesReportPage /> : <Forbidden />; break;
    case "held":
      page = allowed(["manager", "ops_admin"]) ? <HeldPage /> : <Forbidden />; break;
    case "reviews": page = <ReviewsPage me={me} route={route} />; break;
    case "brief": page = <BriefPage type={route.path[1] ?? ""} id={route.path[2] ?? ""} />; break;
    case "manager":
      page = allowed(["manager", "ops_admin"]) ? <ManagerPage /> : <Forbidden />; break;
    case "ops":
      page = allowed(["ops_admin"]) ? <OpsPage /> : <Forbidden who="ops admins" />; break;
    case "users":
      page = allowed(["ops_admin"]) ? <UsersPage /> : <Forbidden who="ops admins" />; break;
    default: page = <LeadsPage me={me} />;
  }

  const logout = async () => {
    try { await api.logout(); } catch { /* ignore: clears the dev cookie only */ }
    try { await signOut({ callbackUrl: "/login" }); } catch (e) { toastError(e, "Sign-out failed"); }
  };

  const nav = (
    <nav aria-label="Primary">
      <ul className="flex flex-col gap-1">
        {NAV.filter((n) => allowed(n.roles)).map((n) => {
          const active = `/${section}` === n.path || (section === "brief" && n.path === "/queue");
          const Icon = n.icon;
          return (
            <li key={n.path}>
              <Link
                href={href(n.path)}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  active && "bg-accent text-accent-foreground",
                )}
              >
                <Icon className="h-4 w-4" aria-hidden="true" />
                <span className="flex-1">{n.label}</span>
                {n.path === "/reviews" && pending !== undefined && pending > 0 && (
                  <Badge variant="default" className="px-1.5" aria-label={`${pending} pending reviews`}>{pending}</Badge>
                )}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );

  const topNav = (
    <nav aria-label="Primary">
      <ul className="flex items-center gap-1">
        {NAV.filter((n) => allowed(n.roles)).map((n) => {
          const active = `/${section}` === n.path || (section === "brief" && n.path === "/queue");
          return (
            <li key={n.path}>
              <Link href={href(n.path)} aria-current={active ? "page" : undefined}
                className={cn("flex items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  active && "bg-secondary font-semibold text-foreground")}>
                {n.label}
                {n.path === "/reviews" && pending !== undefined && pending > 0 && (
                  <Badge variant="default" className="px-1.5" aria-label={`${pending} pending reviews`}>{pending}</Badge>
                )}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );

  const ThemeIcon = theme === "dark" ? Moon : theme === "light" ? Sun : Monitor;
  const userMenu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" className="h-auto min-w-0 justify-start gap-2 rounded-full px-1.5 py-1 text-left" aria-label={`Account menu for ${me.name}`}>
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent text-xs font-bold text-accent-foreground" aria-hidden="true">
            {me.name.split(/\s+/).map((s) => s[0]).join("").slice(0, 2).toUpperCase()}
          </span>
          <span className="hidden min-w-0 flex-1 2xl:block">
            <span className="block truncate text-sm font-medium leading-tight">{me.name}</span>
            <span className="block truncate text-xs leading-tight text-muted-foreground">{ROLE_LABEL[me.role]}</span>
          </span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuLabel className="font-normal">
          <div className="text-sm font-medium">{me.name}</div>
          <div className="truncate text-xs text-muted-foreground">{me.email}</div>
          <Badge variant="info" className="mt-2">{ROLE_LABEL[me.role]}</Badge>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="flex items-center gap-2 text-xs text-muted-foreground"><ThemeIcon className="h-3.5 w-3.5" /> Theme</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={theme} onValueChange={(v) => setTheme(v as Theme)}>
          <DropdownMenuRadioItem value="system">System theme</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="light">Light</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="dark">Dark</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => void logout()}><LogOut /> Sign out</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <TooltipProvider delayDuration={300}>
      <div className="flex min-h-screen flex-col overflow-x-clip">
        <header className="sticky top-0 z-40 border-b bg-background/90 backdrop-blur">
          <div className="mx-auto flex h-14 w-full max-w-[1920px] items-center gap-6 px-4 md:px-6 xl:px-10">
            <Dialog open={menuOpen} onOpenChange={setMenuOpen}>
              <DialogTrigger asChild>
                <Button variant="ghost" size="icon" className="xl:hidden" aria-label="Open navigation"><Menu className="h-5 w-5" /></Button>
              </DialogTrigger>
              <SheetContent>
                <DialogTitle className="px-2 text-lg font-bold">Sales OS</DialogTitle>
                <DialogDescription className="sr-only">Primary navigation</DialogDescription>
                {nav}
              </SheetContent>
            </Dialog>
            <Link href={href(me.role === "salesperson" ? "/leads" : "/today")} className="flex items-center gap-2 whitespace-nowrap text-base font-extrabold tracking-tight">
              <span aria-hidden="true" className="h-6 w-6 rounded-md bg-gradient-to-br from-indigo-600 to-cyan-500" />Sales OS
            </Link>
            <div className="hidden xl:block">{topNav}</div>
            <div className="ml-auto w-auto max-w-[50%]">{userMenu}</div>
          </div>
        </header>
        <main id="main" tabIndex={-1} className="mx-auto w-full min-w-0 max-w-[1920px] flex-1 px-4 pb-12 pt-6 md:px-6 xl:px-10">
          {page}
        </main>
      </div>
    </TooltipProvider>
  );
}

function Forbidden({ who = "managers or ops admins" }: { who?: string }) {
  return <ErrorBox error={new Error(`This page is only available to ${who}.`)} />;
}

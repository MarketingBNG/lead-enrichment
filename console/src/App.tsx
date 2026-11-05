"use client";
import { useEffect, useState } from "react";
import { signOut } from "next-auth/react";
import { api, ApiError } from "./api";
import { href, useRoute } from "./router";
import type { Me, Role } from "./types";
import { ErrorBox, Loading } from "./ui";
import { QueuePage } from "./views/Queue";
import { ReviewsPage } from "./views/Reviews";
import { BriefPage } from "./views/Brief";
import { ManagerPage } from "./views/Manager";
import { OpsPage } from "./views/Ops";
import { UsersPage } from "./views/Users";
import { LeadsPage } from "./views/Leads";
import { LeadDetailPage } from "./views/LeadDetail";

type Theme = "light" | "dark" | "system";

function readTheme(): Theme {
  try {
    const t = localStorage.getItem("sos-theme");
    if (t === "light" || t === "dark") return t;
  } catch { /* storage unavailable */ }
  return "system";
}

function useTheme(): [Theme, (t: Theme) => void] {
  const [theme, setTheme] = useState<Theme>(readTheme);
  useEffect(() => {
    const root = document.documentElement;
    if (theme === "system") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", theme);
    try {
      if (theme === "system") localStorage.removeItem("sos-theme");
      else localStorage.setItem("sos-theme", theme);
    } catch { /* ignore */ }
  }, [theme]);
  return [theme, setTheme];
}

interface NavItem { path: string; label: string; roles: Role[] }
const NAV: NavItem[] = [
  { path: "/leads", label: "Leads", roles: ["salesperson", "manager", "ops_admin"] },
  { path: "/queue", label: "My Queue", roles: ["salesperson", "manager", "ops_admin"] },
  { path: "/reviews", label: "Reviews", roles: ["salesperson", "manager", "ops_admin"] },
  { path: "/manager", label: "Manager", roles: ["manager", "ops_admin"] },
  { path: "/ops", label: "Ops", roles: ["ops_admin"] },
  { path: "/users", label: "Users", roles: ["ops_admin"] },
];

export function App() {
  const route = useRoute();
  const [theme, setTheme] = useTheme();
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [meError, setMeError] = useState<unknown>();

  const loadMe = () => {
    setMeError(undefined);
    api.me().then(setMe, (e) => {
      if (e instanceof ApiError && e.status === 401) setMe(null);
      else { setMe(null); setMeError(e); }
    });
  };
  useEffect(loadMe, []);
  useEffect(() => {
    if (me === null && !meError) window.location.replace("/login");
  }, [me, meError]);

  if (me === undefined) return <main className="container"><Loading label="Checking your session" /></main>;
  if (me === null) {
    return meError
      ? <main className="container">
          <ErrorBox error={meError instanceof ApiError && meError.status === 403 ? new Error("Your Google account's domain isn't allowed.") : meError} />
          <button className="btn" onClick={() => void signOut({ callbackUrl: "/login" })}>Sign out and try another account</button>
        </main>
      : <main className="container"><Loading label="Redirecting to sign-in" /></main>;
  }

  const section = route.path[0] ?? "leads";
  const allowed = (roles: Role[]) => roles.includes(me.role);

  let page: JSX.Element;
  switch (section) {
    case "leads": page = route.path[1] ? <LeadDetailPage id={route.path[1]} me={me} /> : <LeadsPage me={me} />; break;
    case "queue": page = <QueuePage />; break;
    case "reviews": page = <ReviewsPage me={me} route={route} />; break;
    case "brief": page = <BriefPage type={route.path[1] ?? ""} id={route.path[2] ?? ""} />; break;
    case "manager":
      page = allowed(["manager", "ops_admin"]) ? <ManagerPage /> : <Forbidden />; break;
    case "ops":
      page = allowed(["ops_admin"]) ? <OpsPage /> : <Forbidden />; break;
    case "users":
      page = allowed(["ops_admin"]) ? <UsersPage /> : <Forbidden />; break;
    default: page = <LeadsPage me={me} />;
  }

  const logout = async () => {
    try { await api.logout(); } catch { /* ignore: clears the dev cookie only */ }
    await signOut({ callbackUrl: "/login" });
  };

  return (
    <>
      <a href="#main" className="skip-link" onClick={(e) => { e.preventDefault(); document.getElementById("main")?.focus(); }}>
        Skip to content
      </a>
      <header className="topbar">
        <div className="topbar-inner">
          <a className="brand" href={href("/leads")}>Sales OS</a>
          <nav aria-label="Primary">
            <ul className="nav">
              {NAV.filter((n) => allowed(n.roles)).map((n) => {
                const active = `/${section}` === n.path || (section === "brief" && n.path === "/queue");
                return (
                  <li key={n.path}>
                    <a href={href(n.path)} aria-current={active ? "page" : undefined}>{n.label}</a>
                  </li>
                );
              })}
            </ul>
          </nav>
          <div className="topbar-right">
            <label className="sr-only" htmlFor="theme">Theme</label>
            <select id="theme" className="select-sm" value={theme} onChange={(e) => setTheme(e.target.value as Theme)}>
              <option value="system">System theme</option>
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </select>
            <span className="who" title={me.email}>{me.name} <span className="muted">· {me.role.replace("_", " ")}</span></span>
            <button className="btn btn-ghost btn-sm" onClick={logout}>Sign out</button>
          </div>
        </div>
      </header>
      <main id="main" className="container" tabIndex={-1}>{page}</main>
    </>
  );
}

function Forbidden() {
  return <ErrorBox error={new Error("This page is only available to managers or ops admins.")} />;
}

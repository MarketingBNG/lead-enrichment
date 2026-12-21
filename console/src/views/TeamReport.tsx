"use client";
/** Team report: Sales, Speed to lead, Pipeline and Research in one page (replaces Manager, Reports and Sales report). */
import { useState } from "react";
import { DepartmentPicker } from "../department";
import { alloc } from "../allocation";
import { navigate, useRoute } from "../router";
import { PageHeader, useAsync } from "../ui";
import type { Me } from "../types";
import { ReportsTab } from "./Allocation";
import { ManagerPage } from "./Manager";
import { OverviewPage } from "./Overview";
import { SalesReportPage } from "./SalesReport";
import { LeadTrackerTab } from "./LeadTracker";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

const TABS = ["sales", "tracker", "speed", "pipeline", "research"] as const;
type Tab = (typeof TABS)[number];

export function TeamReportPage({ me }: { me: Me }) {
  const route = useRoute();
  const q = route.query.get("tab");
  const [tab, setTab] = useState<Tab>(TABS.includes(q as Tab) ? (q as Tab) : "sales");
  const cfg = useAsync(() => alloc.config().catch(() => null), []);
  return (
    <section aria-labelledby="team-h">
      <PageHeader id="team-h" title="Team report"><DepartmentPicker /></PageHeader>
      <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
        <TabsList className="mb-4">
          <TabsTrigger value="sales">Sales</TabsTrigger>
          <TabsTrigger value="tracker">Lead tracker</TabsTrigger>
          <TabsTrigger value="speed">Speed to lead</TabsTrigger>
          <TabsTrigger value="pipeline">Pipeline</TabsTrigger>
          <TabsTrigger value="research">Research</TabsTrigger>
        </TabsList>
        <TabsContent value="sales" className="mt-0"><SalesReportPage embedded /></TabsContent>
        <TabsContent value="tracker" className="mt-0"><LeadTrackerTab /></TabsContent>
        <TabsContent value="speed" className="mt-0"><ReportsTab off={cfg.data?.enabled === false} onRules={() => navigate("/allocation", { tab: "rules" })} /></TabsContent>
        <TabsContent value="pipeline" className="mt-0"><ManagerPage embedded /></TabsContent>
        <TabsContent value="research" className="mt-0"><OverviewPage me={me} /></TabsContent>
      </Tabs>
    </section>
  );
}

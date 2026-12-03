import { useState } from "react";
import { RefreshCw } from "lucide-react";
import { PageHeader } from "../ui";
import { Button } from "@/components/ui/button";
import { HealthLine, OpsPage } from "./Ops";
import { UsersPage } from "./Users";
import { AiBudgetAdmin } from "./AiBudget";

/** One Admin page: health line first, then people, then system details (replaces the separate Ops and Users pages). */
export function AdminPage() {
  const [n, setN] = useState(0);
  return (
    <section aria-labelledby="admin-h">
      <PageHeader id="admin-h" title="Admin">
        <Button size="sm" variant="outline" onClick={() => setN((x) => x + 1)}><RefreshCw /> Refresh</Button>
      </PageHeader>
      <HealthLine key={`h${n}`} />
      <div className="mb-8"><UsersPage key={`u${n}`} embedded /></div>
      <AiBudgetAdmin key={`b${n}`} />
      <OpsPage key={`o${n}`} embedded />
    </section>
  );
}

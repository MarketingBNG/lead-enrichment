import { useState } from "react";
import { RefreshCw } from "lucide-react";
import { PageHeader } from "../ui";
import { Button } from "@/components/ui/button";
import { HealthLine, OpsPage } from "./Ops";
import { UsersPage } from "./Users";
import { DepartmentsBoard } from "./Departments";
import { ApiKeysPage } from "./ApiKeys";
import { DialerLinkPage } from "./DialerLink";
import { SpendingPage } from "./Spending";
import { RevenueRulePage } from "./RevenueRule";
import { DigestPage } from "./Digest";
import { AlertChannelPage } from "./AlertChannel";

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
      <DepartmentsBoard key={`dp${n}`} />
      <SpendingPage key={`s${n}`} />
      <ApiKeysPage key={`k${n}`} />
      <DialerLinkPage key={`d${n}`} />
      <AlertChannelPage key={`a${n}`} />
      <DigestPage key={`g${n}`} />
      <RevenueRulePage key={`r${n}`} />
      <OpsPage key={`o${n}`} embedded />
    </section>
  );
}

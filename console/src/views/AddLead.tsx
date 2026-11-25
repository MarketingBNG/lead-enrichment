import { useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { api, ApiError } from "../api";
import type { CustomLeadResult } from "../types";
import { toastError } from "../ui";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

const EMPTY = { firstName: "", lastName: "", company: "", website: "", email: "", linkedinUrl: "", title: "", phone: "", ownerId: "" };
type Form = typeof EMPTY;

const FIELDS: Array<{ k: Exclude<keyof Form, "ownerId">; label: string; type?: string; placeholder?: string; required?: boolean; max: number; auto?: string }> = [
  { k: "firstName", label: "First name", required: true, max: 80, auto: "off" },
  { k: "lastName", label: "Last name", required: true, max: 80, auto: "off" },
  { k: "company", label: "Company", max: 160 },
  { k: "website", label: "Website", placeholder: "company.com", max: 200 },
  { k: "email", label: "Work email", type: "email", max: 254 },
  { k: "linkedinUrl", label: "LinkedIn link", placeholder: "linkedin.com/in/name", max: 300 },
  { k: "title", label: "Job title", max: 120 },
  { k: "phone", label: "Phone", type: "tel", max: 40 },
];

/** Small form to add a lead by hand (managers and admins). Saved in Sales OS only; research starts right away. */
export function AddLeadDialog({ open, onClose, owners, onAdded, onOpenExisting }: {
  open: boolean; onClose: () => void; owners: Array<{ id: string; name: string }>;
  onAdded: (r: CustomLeadResult) => void; onOpenExisting: (id: string) => void;
}) {
  const [f, setF] = useState<Form>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const [dupId, setDupId] = useState<string>();
  const close = () => { if (!busy) { onClose(); setErr(undefined); setDupId(undefined); } };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(undefined); setDupId(undefined);
    try {
      const r = await api.addLead(Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.trim()]).filter(([, v]) => v)) as Parameters<typeof api.addLead>[0]);
      setF(EMPTY);
      onAdded(r);
    } catch (x) {
      if (x instanceof ApiError && x.status === 409 && x.body && typeof (x.body as { id?: unknown }).id === "string") setDupId((x.body as { id: string }).id);
      if (x instanceof ApiError && x.status >= 400 && x.status < 500) setErr(x.message);
      else toastError(x, "Could not add the lead");
    } finally { setBusy(false); }
  };
  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) close(); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <div>
          <DialogTitle>Add a lead</DialogTitle>
          <DialogDescription className="mt-1">Saved in Sales OS only, not Zoho. Research starts right away.</DialogDescription>
        </div>
        <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2">
          {FIELDS.map((x) => (
            <div key={x.k} className="grid gap-1.5">
              <Label htmlFor={`al-${x.k}`}>{x.label}{x.required && <span className="text-destructive" aria-hidden="true"> *</span>}</Label>
              <Input id={`al-${x.k}`} type={x.type ?? "text"} required={x.required} maxLength={x.max} placeholder={x.placeholder} autoComplete={x.auto}
                value={f[x.k]} onChange={(e) => setF({ ...f, [x.k]: e.target.value })} />
            </div>
          ))}
          <div className="grid gap-1.5 sm:col-span-2">
            <Label htmlFor="al-owner">Owner</Label>
            <Select value={f.ownerId || "__none"} onValueChange={(v) => setF({ ...f, ownerId: v === "__none" ? "" : v })}>
              <SelectTrigger id="al-owner"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="__none">No owner yet</SelectItem>
                {owners.map((o) => <SelectItem key={o.id} value={o.id}>{o.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          {err && (
            <p role="alert" className="text-sm text-destructive sm:col-span-2">
              {err}{dupId && <> <button type="button" className="underline" onClick={() => { onOpenExisting(dupId); setErr(undefined); setDupId(undefined); }}>Open it</button></>}
            </p>
          )}
          <div className="flex justify-end gap-2 sm:col-span-2">
            <Button type="button" variant="outline" onClick={close} disabled={busy}>Cancel</Button>
            <Button type="submit" disabled={busy}>{busy && <Loader2 className="animate-spin" />}Add and research</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

"use client";
// shadcn toast store (simplified from the canonical use-toast hook).
import * as React from "react";
import type { ToastActionElement, ToastProps } from "./toast";

const TOAST_LIMIT = 2;
const TOAST_REMOVE_DELAY = 1000;

type ToasterToast = ToastProps & {
  id: string;
  title?: React.ReactNode;
  description?: React.ReactNode;
  action?: ToastActionElement;
};

type State = { toasts: ToasterToast[] };
type Action =
  | { type: "ADD"; toast: ToasterToast }
  | { type: "UPDATE"; toast: Partial<ToasterToast> & { id: string } }
  | { type: "DISMISS"; id?: string }
  | { type: "REMOVE"; id?: string };

let count = 0;
const genId = () => (count = (count + 1) % Number.MAX_SAFE_INTEGER).toString();
const timeouts = new Map<string, ReturnType<typeof setTimeout>>();
const listeners: Array<(s: State) => void> = [];
let memory: State = { toasts: [] };

function queueRemove(id: string) {
  if (timeouts.has(id)) return;
  timeouts.set(id, setTimeout(() => { timeouts.delete(id); dispatch({ type: "REMOVE", id }); }, TOAST_REMOVE_DELAY));
}

function reducer(state: State, a: Action): State {
  switch (a.type) {
    case "ADD": return { toasts: [a.toast, ...state.toasts].slice(0, TOAST_LIMIT) };
    case "UPDATE": return { toasts: state.toasts.map((t) => (t.id === a.toast.id ? { ...t, ...a.toast } : t)) };
    case "DISMISS":
      if (a.id) queueRemove(a.id); else state.toasts.forEach((t) => queueRemove(t.id));
      return { toasts: state.toasts.map((t) => (a.id === undefined || t.id === a.id ? { ...t, open: false } : t)) };
    case "REMOVE": return { toasts: a.id === undefined ? [] : state.toasts.filter((t) => t.id !== a.id) };
  }
}

function dispatch(a: Action) {
  memory = reducer(memory, a);
  listeners.forEach((l) => l(memory));
}

type ToastInput = Omit<ToasterToast, "id">;

function toast(props: ToastInput) {
  const id = genId();
  const dismiss = () => dispatch({ type: "DISMISS", id });
  dispatch({ type: "ADD", toast: { duration: props.variant === "success" ? 3000 : undefined, ...props, id, open: true, onOpenChange: (open) => { if (!open) dismiss(); } } });
  return { id, dismiss };
}

function useToast() {
  const [state, setState] = React.useState<State>(memory);
  React.useEffect(() => {
    listeners.push(setState);
    return () => { const i = listeners.indexOf(setState); if (i > -1) listeners.splice(i, 1); };
  }, []);
  return { ...state, toast, dismiss: (id?: string) => dispatch({ type: "DISMISS", id }) };
}

export { useToast, toast };

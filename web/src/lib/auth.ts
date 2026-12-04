import { useSyncExternalStore } from "react";
import { freeStatus } from "./clients";
import { navigate } from "./nav";
import type { FreeStatus } from "./picker";

// Whether this browser is connected to OpenRouter. The key itself stays on the
// server, sealed in an HttpOnly cookie; the page only ever learns this much.
export interface AuthState {
  connected: boolean;
  limitRemaining: number | null;
  expiresAt: string | null;
  error?: "key_invalid" | "key_out_of_credit";
}

// Why the last sign-in didn't take, from the callback's `?connect=` redirect.
export type ConnectError = "needs_limit" | "failed";

let state: AuthState | null = null;
let connectError: ConnectError | null = null;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => (listeners.add(l), () => listeners.delete(l));

let freeState: FreeStatus | null = null;
let freeInFlight: Promise<FreeStatus> | null = null;
const freeListeners = new Set<() => void>();
const notifyFree = () => freeListeners.forEach((l) => l());
const subscribeFree = (l: () => void) => (freeListeners.add(l), () => freeListeners.delete(l));

export const useAuth = () => useSyncExternalStore(subscribe, () => state);
export const useConnectError = () => useSyncExternalStore(subscribe, () => connectError);
export const useFreeStatus = () => useSyncExternalStore(subscribeFree, () => freeState);

export function refreshFreeStatus(): Promise<FreeStatus> {
  if (!freeInFlight) {
    freeInFlight = freeStatus()
      .then((next) => {
        freeState = next;
        notifyFree();
        return next;
      })
      .finally(() => {
        freeInFlight = null;
      });
  }
  return freeInFlight;
}

export async function refreshAuth(): Promise<void> {
  try {
    const r = await fetch("/api/auth/me");
    state = r.ok ? await r.json() : { connected: false, limitRemaining: null, expiresAt: null };
  } catch {
    state = { connected: false, limitRemaining: null, expiresAt: null };
  }
  notify();
}

// Picks up the callback's verdict and tidies the URL, checks feature status,
// and only asks `/api/auth/me` when OpenRouter Connect is enabled.
export async function initAuth() {
  const q = new URLSearchParams(location.search);
  const c = q.get("connect");
  if (c) {
    connectError = c === "needs_limit" ? "needs_limit" : "failed";
    q.delete("connect");
    const rest = q.toString();
    navigate(`${location.pathname}${rest ? `?${rest}` : ""}`, { replace: true });
  }
  const free = await refreshFreeStatus();
  if (!free.connectEnabled) {
    state = { connected: false, limitRemaining: null, expiresAt: null };
    notify();
    return;
  }
  return refreshAuth();
}

// The server sends the player back to this same page afterwards.
export const signIn = () => signInTo(location.pathname + location.search);

// …or to `back`, a path on this site.
export function signInTo(back: string) {
  location.href = `/api/auth/start?${new URLSearchParams({ return: back })}`;
}

export async function signOut() {
  await fetch("/api/auth/signout", { method: "POST" }).catch(() => {});
  connectError = null;
  await refreshAuth();
}

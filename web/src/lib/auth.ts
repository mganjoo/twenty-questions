import { useSyncExternalStore } from "react";

let apiKey: string | null = null;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

export const useApiKey = () =>
  useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => apiKey,
  );

export function signOut() {
  apiKey = null;
  notify();
}

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export async function signIn() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  sessionStorage.setItem("pkce_verifier", verifier);
  sessionStorage.setItem("pkce_return", location.hash || "#/");
  const callback = `${location.origin}${location.pathname}`;
  location.href = `https://openrouter.ai/auth?${new URLSearchParams({ callback_url: callback, code_challenge: challenge, code_challenge_method: "S256" })}`;
}

export async function finishSignIn(): Promise<void> {
  const code = new URLSearchParams(location.search).get("code");
  const verifier = sessionStorage.getItem("pkce_verifier");
  if (!code || !verifier) return;
  sessionStorage.removeItem("pkce_verifier");
  const back = sessionStorage.getItem("pkce_return") ?? "#/";
  history.replaceState(null, "", `${location.pathname}${back}`);
  const res = await fetch("https://openrouter.ai/api/v1/auth/keys", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: "S256" }),
  });
  if (!res.ok) return;
  apiKey = (await res.json()).key ?? null;
  notify();
}

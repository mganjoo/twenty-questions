import type { Pair } from "../../../src/engine/models";
import type { PausedEvent, StartEvent, StartGameResponse, StreamEvent, ThinkingEvent } from "../../../src/server/events";
import type { GameEvent, GameResult } from "../../../src/engine/types";

export interface WatchState {
  start: StartEvent | null;
  events: GameEvent[];
  thinking: ThinkingEvent["side"] | null;
  // Why the game is waiting on the player's key, while it is.
  paused: PausedEvent["reason"] | null;
  result: GameResult | null;
}

export const emptyWatch = (): WatchState => ({ start: null, events: [], thinking: null, paused: null, result: null });

export function watchReducer(s: WatchState, e: StreamEvent): WatchState {
  switch (e.type) {
    case "start":
      return { ...s, start: e };
    case "thinking":
      return { ...s, thinking: e.side };
    case "paused":
      return { ...s, thinking: null, paused: e.reason };
    case "resumed":
      return { ...s, paused: null };
    case "result":
      return { ...s, thinking: null, paused: null, result: e.result };
    case "nudge":
      return s;
    default:
      return { ...s, events: [...s.events, e], thinking: null };
  }
}

export const turnsShown = (events: GameEvent[]) => events.reduce((n, e) => (e.type === "nudge" ? n : Math.max(n, e.turn)), 0);

export function endLabel(r: GameResult): { text: string; win: boolean } {
  if (r.outcome === "won") return { text: `Got it in ${r.turnsUsed}`, win: true };
  if (r.outcome === "lost") return { text: "Stumped", win: false };
  return { text: "Game over", win: false };
}

export async function startGame(title: string, reveal: boolean, pair: Pair): Promise<{ id: string } | { message: string }> {
  try {
    const r = await fetch("/api/games", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title, reveal, ...pair }) });
    const body = (await r.json().catch(() => null)) as StartGameResponse | null;
    if (body && "id" in body) return body;
    return { message: body && "message" in body && body.message ? body.message : "Couldn't start. Try again." };
  } catch {
    return { message: "Couldn't start. Try again." };
  }
}

// Calls back with each event; closes itself after the result, since
// EventSource would otherwise reconnect forever.
export function watchGame(id: string, on: (e: StreamEvent) => void, onLost: () => void): () => void {
  const src = new EventSource(`/api/games/${id}/events`);
  src.onmessage = (m) => {
    const e = JSON.parse(m.data) as StreamEvent;
    on(e);
    if (e.type === "result") src.close();
  };
  src.onerror = () => {
    if (src.readyState === EventSource.CLOSED) onLost();
  };
  return () => src.close();
}

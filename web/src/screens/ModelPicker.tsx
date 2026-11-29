import { useEffect, useRef, useState } from "react";
import { signIn, signOut, useConnectError } from "../lib/auth";
import { FREE_PAIR, MODELS, modelName, type Pair } from "../lib/clients";
import { roundsLeft, type FreeStatus } from "../lib/picker";

const Chevron = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M6 9l6 6 6-6" />
  </svg>
);

const Check = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5 12.5l4.5 4.5L19 7.5" />
  </svg>
);

type Side = keyof Pair;
const ROLE: Record<Side, string> = { guesser: "asks", answerer: "answers" };

function ModelSelect({ side, model, onModel }: { side: Side; model: string; onModel: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const options = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    if (!open) return;
    options.current[Math.max(0, MODELS.findIndex((m) => m.id === model))]?.focus();
    const away = (e: PointerEvent) => !wrap.current?.contains(e.target as Node) && setOpen(false);
    addEventListener("pointerdown", away);
    return () => removeEventListener("pointerdown", away);
  }, [open]);

  function close() {
    setOpen(false);
    button.current?.focus();
  }

  function onKey(e: React.KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
      return;
    }
    if (e.key === "Tab") return setOpen(false);
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const at = options.current.indexOf(document.activeElement as HTMLButtonElement);
    options.current[(at + step + MODELS.length) % MODELS.length]?.focus();
  }

  return (
    <span className={`model-pick model-pick-${side}`} ref={wrap}>
      <button
        ref={button}
        type="button"
        className="model-button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${modelName(model)} ${ROLE[side]}`}
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !open) {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        {modelName(model)}
        <Chevron />
      </button>
      <span className="model-role">{ROLE[side]}</span>
      {open && (
        <div className="model-menu" role="listbox" aria-label={side === "guesser" ? "Guesser" : "Answerer"} onKeyDown={onKey}>
          {MODELS.map((m, i) => (
            <button
              key={m.id}
              ref={(el) => {
                options.current[i] = el;
              }}
              type="button"
              role="option"
              aria-selected={m.id === model}
              className={`model-option ${m.id === model ? "on" : ""}`}
              onClick={() => {
                onModel(m.id);
                close();
              }}
            >
              {m.name}
              {m.id === FREE_PAIR[side] && <span className="badge badge-free">free</span>}
            </button>
          ))}
        </div>
      )}
    </span>
  );
}

export function ModelPicker({
  pair,
  onPair,
  free,
  beside,
}: {
  pair: Pair;
  onPair: (p: Pair) => void;
  free: FreeStatus | null;
  beside: "rounds" | "connect" | "connected" | "none";
}) {
  const connectError = useConnectError();
  return (
    <div className="model-row">
      <ModelSelect side="guesser" model={pair.guesser} onModel={(guesser) => onPair({ ...pair, guesser })} />
      <ModelSelect side="answerer" model={pair.answerer} onModel={(answerer) => onPair({ ...pair, answerer })} />
      <span className="model-gap" />
      {beside === "rounds" && <span className="badge badge-free">{roundsLeft(free)} rounds left</span>}
      {beside === "connect" && (
        <>
          {connectError && <span className="connect-error">{connectError === "needs_limit" ? "Needs a spending limit and expiry" : "Couldn't connect"}</span>}
          <button type="button" className="connect" onClick={signIn}>
            Connect OpenRouter
          </button>
        </>
      )}
      {beside === "connected" && (
        <button type="button" className="badge badge-free" onClick={signOut} title="Disconnect">
          <Check />
          OpenRouter
        </button>
      )}
    </div>
  );
}

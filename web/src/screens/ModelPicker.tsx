import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { signOut } from "../lib/auth";
import { AUTO_ANSWERER, FREE_PAIR, MODELS, modelName, type Pair } from "../lib/clients";
import { roundsLabel, roundsLeft, type FreeStatus } from "../lib/picker";

const Chevron = ({ size = 14 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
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
  onConnect,
}: {
  pair: Pair;
  onPair: (p: Pair) => void;
  free: FreeStatus | null;
  beside: "rounds" | "connect" | "connected" | "none";
  onConnect: () => void;
}) {
  return (
    <div className="model-row">
      <ModelSelect side="guesser" model={pair.guesser} onModel={(guesser) => onPair({ ...pair, guesser })} />
      <ModelSelect side="answerer" model={pair.answerer} onModel={(answerer) => onPair({ ...pair, answerer })} />
      <span className="model-gap" />
      {beside === "rounds" && <span className="badge badge-free">{roundsLabel(roundsLeft(free))}</span>}
      {beside === "connect" && (
        <button type="button" className="connect" onClick={onConnect}>
          Connect OpenRouter
        </button>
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

const HUMAN_OPTIONS: ReadonlyArray<{ id: string; name: string; free?: boolean }> = [
  { id: AUTO_ANSWERER, name: modelName(AUTO_ANSWERER), free: true },
  ...MODELS,
];

/** Quiet, secondary answerer selector rendered below Start in Me mode. */
export function HumanModelPicker({
  model,
  onModel,
  free,
  beside,
}: {
  model: string;
  onModel: (id: string) => void;
  free: FreeStatus | null;
  beside: "rounds" | "connect" | "connected" | "none";
}) {
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<{ up: boolean; maxHeight: number }>({ up: false, maxHeight: 380 });
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const options = useRef<Array<HTMLButtonElement | null>>([]);

  useLayoutEffect(() => {
    if (!open || !wrap.current) return;
    const measure = () => {
      if (!wrap.current) return;
      const rect = wrap.current.getBoundingClientRect();
      const vh = window.innerHeight;
      const below = Math.max(0, vh - rect.bottom - 16);
      const above = Math.max(0, rect.top - 16);
      const needed = 365;
      const up = below < needed && above > below;
      const maxHeight = Math.max(180, Math.floor(Math.min(400, up ? above : below)));
      setPlacement({ up, maxHeight });
    };
    measure();
    addEventListener("resize", measure);
    return () => removeEventListener("resize", measure);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    options.current[Math.max(0, HUMAN_OPTIONS.findIndex((m) => m.id === model))]?.focus();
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
    options.current[(at + step + HUMAN_OPTIONS.length) % HUMAN_OPTIONS.length]?.focus();
  }

  const exhaustedAuto = beside === "connect" && model === AUTO_ANSWERER && free !== null;
  const paidNeedsKey = beside === "connect" && model !== AUTO_ANSWERER;

  return (
    <div className="human-model-bar" ref={wrap}>
      <span className="human-model-pick">
        <button
          ref={button}
          type="button"
          className={`human-model-trigger ${open ? "open" : ""}`}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-label={`Answerer model: ${modelName(model)}`}
          onClick={() => setOpen(!open)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" && !open) {
              e.preventDefault();
              setOpen(true);
            }
          }}
        >
          <span className="human-model-label">Model:</span>
          <span className="human-model-name">{modelName(model)}</span>
          <Chevron size={13} />
        </button>
        {open && (
          <div
            className={`model-menu human-model-menu ${placement.up ? "up" : ""}`}
            style={{ maxHeight: placement.maxHeight }}
            role="listbox"
            aria-label="Answerer"
            onKeyDown={onKey}
          >
            {HUMAN_OPTIONS.map((m, i) => {
              const selected = m.id === model;
              return (
                <Fragment key={m.id}>
                  <button
                    ref={(el) => {
                      options.current[i] = el;
                    }}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className={`model-option ${selected ? "on" : ""}`}
                    onClick={() => {
                      onModel(m.id);
                      close();
                    }}
                  >
                    <span>{m.name}</span>
                    <span className="model-option-right">
                      {m.free && <span className="badge badge-free">free</span>}
                      {selected && (
                        <span className="model-option-check" aria-hidden="true">
                          <Check />
                        </span>
                      )}
                    </span>
                  </button>
                  {i === 0 && (
                    <>
                      <div className="model-menu-sep" role="separator" />
                      <div className="model-menu-head" aria-hidden="true">
                        With OpenRouter
                      </div>
                    </>
                  )}
                </Fragment>
              );
            })}
          </div>
        )}
      </span>
      {beside === "rounds" && (
        <>
          <span className="human-model-sep" aria-hidden="true">
            ·
          </span>
          <span className="human-model-meta">{roundsLabel(roundsLeft(free, "human"))}</span>
        </>
      )}
      {exhaustedAuto && (
        <>
          <span className="human-model-sep" aria-hidden="true">
            ·
          </span>
          <span className="human-model-meta human-model-warn">No free rounds left</span>
        </>
      )}
      {paidNeedsKey && (
        <>
          <span className="human-model-sep" aria-hidden="true">
            ·
          </span>
          <span className="human-model-meta human-model-warn">Needs OpenRouter</span>
        </>
      )}
      {beside === "connected" && (
        <>
          <span className="human-model-sep" aria-hidden="true">
            ·
          </span>
          <button type="button" className="human-connected" onClick={signOut} title="Disconnect">
            <Check />
            OpenRouter
          </button>
        </>
      )}
    </div>
  );
}

import { useCallback, useEffect, useRef, useState } from "react";
import { play } from "../../../src/engine/game";
import { LlmGuesser } from "../../../src/engine/guesser";
import type { Answerer, AnswerResult } from "../../../src/engine/answerer";
import type { ChatClient } from "../../../src/engine/openrouter";
import type { Answer } from "../../../src/engine/rules";
import type { Category, GameEvent, GameResult } from "../../../src/engine/types";
import { RelayJudge, validateQuestion } from "./clients";

export interface Secret {
  title: string;
  summary: string;
  thumbnail?: string;
  redirects: string[];
  category: Category;
}

class HumanAnswerer implements Answerer {
  resolve: ((a: Answer) => void) | null = null;
  constructor(private readonly onAsk: (q: string) => void) {}
  async answer(question: string): Promise<AnswerResult> {
    const result = (answer: Answer, reason = ""): AnswerResult => ({ answer, reason, rejectedReplies: [], commands: [], cited: [], citedUnseen: [] });
    const check = await validateQuestion(question).catch(() => null);
    if (check?.invalid) return result("invalid_question", `Jev: ${Math.round(check.pInvalid * 100)}% sure it isn't a yes/no question`);
    this.onAsk(question);
    return new Promise((res) => {
      this.resolve = (answer) => res(result(answer));
    });
  }
  noteWrongGuess() {}
}

export type Phase = "thinking" | "asking" | "judging" | "over";

export function useHumanGame(secret: Secret, client: ChatClient, model: string, reveal: boolean) {
  const [events, setEvents] = useState<GameEvent[]>([]);
  const [question, setQuestion] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>("thinking");
  const [result, setResult] = useState<GameResult | null>(null);
  const answerer = useRef<HumanAnswerer | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    const human = new HumanAnswerer((q) => {
      setQuestion(q);
      setPhase("asking");
    });
    answerer.current = human;
    const guesser = new LlmGuesser(client, model, abort.signal);
    const judge = new RelayJudge(secret);
    const realJudge = judge.judge.bind(judge);
    judge.judge = async (g) => {
      setQuestion(g);
      setPhase("judging");
      return realJudge(g);
    };
    play({
      id: crypto.randomUUID(),
      target: { id: secret.title, title: secret.title, category: secret.category },
      guesser,
      answerer: human,
      judge,
      guesserModel: model,
      answererModel: "human",
      revealCategory: reveal,
      onEvent: (e) => {
        if (abort.signal.aborted) return;
        setEvents((prev) => [...prev, e]);
        setPhase("thinking");
      },
      usage: () => ({ guesser: guesser.usage }),
    }).then((r) => {
      if (abort.signal.aborted) return;
      setResult(r);
      setPhase("over");
    });
    return () => abort.abort();
  }, [secret, client, model, reveal]);

  const answer = useCallback((a: Answer) => {
    const r = answerer.current?.resolve;
    if (!r) return;
    answerer.current!.resolve = null;
    setPhase("thinking");
    r(a);
  }, []);

  return { events, question, phase, result, answer };
}

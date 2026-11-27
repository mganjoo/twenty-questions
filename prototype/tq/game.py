"""One game of 20 Questions between a guesser model and an answerer model.

Rules:
- With reveal_category, the guesser is told the target's category up front.
- The guesser acts only through two tools: ask_question (a yes/no question) and
  make_guess. Each call uses one of the 20 turns, including wrong guesses and
  questions the answerer calls invalid.
- The answerer can read the target's Wikipedia snapshot through tools if it wants;
  whether it does, and how well it answers, is part of what's measured.
- The answerer's reply must start with exactly one of: Yes, No, Maybe, I don't know,
  Invalid question. Anything after that first line is its private reason, which the
  guesser never sees. If the first line is anything else, we add a correction to its
  conversation and ask again, so no hint ("No, but close!") can reach the guesser.
- The answerer plays one continuous conversation (each question is a turn), so it
  sees the game so far; answerer_history=False starts it fresh for every question.
- A guess is judged correct or incorrect, nothing in between.
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, field

from pydantic import BaseModel

from .models import ModelSpec, Usage, client

MAX_TURNS = 20
MAX_NUDGES = 3
MAX_ANSWER_RETRIES = 3

# ---------------------------------------------------------------- answerer

REPLY_TEXT = {"yes": "Yes.", "no": "No.", "maybe": "Maybe.", "i_dont_know": "I don't know.",
              "invalid_question": "Invalid question."}
_VALID_REPLIES = {"yes": "yes", "no": "no", "maybe": "maybe",
                  "idontknow": "i_dont_know", "idonotknow": "i_dont_know",
                  "invalidquestion": "invalid_question"}

ANSWERER_SYSTEM = """\
You are the answerer in a game of 20 Questions. The secret answer is:

  {name}  (category: {category})

The Wikipedia article about it ({lines} lines) is available if you want it, through
the read_reference and search_reference tools.

The player will ask you yes/no questions, one per message. Answer the most natural
reading of each question. Compound questions ("Is it associated with art, music, or
literature?") are fine: an "or" question is true if any part is. Don't use Maybe to
dodge a question that has a clear answer.

Format every reply like this:
- First line: exactly one of Yes, No, Maybe, I don't know, Invalid question.
- After that: a sentence or two on why, citing the article lines it rests on, like
  [L14] or [L14-L16]. The player never sees this part.
"""

CORRECTION = ("That reply isn't allowed. The first line must be exactly one of: Yes, No, "
              "Maybe, I don't know, Invalid question. Put any explanation on the lines after it.")

ANSWERER_TOOLS = [
    {
        "name": "read_reference",
        "description": "Read lines from the Wikipedia article about the secret answer.",
        "strict": True,
        "input_schema": {
            "type": "object",
            "properties": {
                "start_line": {"type": "integer", "description": "1-based first line to read."},
                "num_lines": {"type": "integer", "description": "How many lines to read (max 200)."},
            },
            "required": ["start_line", "num_lines"],
            "additionalProperties": False,
        },
    },
    {
        "name": "search_reference",
        "description": "Find lines in the Wikipedia article containing a word or phrase (case-insensitive).",
        "strict": True,
        "input_schema": {
            "type": "object",
            "properties": {"query": {"type": "string"}},
            "required": ["query"],
            "additionalProperties": False,
        },
    },
]


def parse_reply(text: str) -> tuple[str | None, str]:
    """Split a reply into (answer, reason).

    The first non-empty line must be one of the five answers; only case, whitespace
    and punctuation are forgiven ("No." passes, "No, but you're close" does not).
    Returns (None, ...) if it isn't.
    """
    lines = [l for l in text.strip().splitlines() if l.strip()]
    if not lines:
        return None, ""
    answer = _VALID_REPLIES.get(re.sub(r"[^a-z]", "", lines[0].lower()))
    return answer, "\n".join(lines[1:]).strip()


class Reference:
    """The target's Wikipedia snapshot, readable by line range or keyword."""

    def __init__(self, text: str) -> None:
        self.lines = text.splitlines()
        self.seen: set[int] = set()  # line numbers the answerer has been shown

    def read(self, start_line: int, num_lines: int) -> str:
        start = max(start_line, 1)
        chunk = self.lines[start - 1 : start - 1 + max(1, min(num_lines, 200))]
        if not chunk:
            return f"(no lines there; the article has {len(self.lines)} lines)"
        self.seen.update(range(start, start + len(chunk)))
        return "\n".join(f"{start + i}: {l}" for i, l in enumerate(chunk))

    def search(self, query: str) -> str:
        q = query.lower()
        hits = [i for i, l in enumerate(self.lines, 1) if q in l.lower()]
        if not hits:
            return f"(no lines contain {query!r})"
        self.seen.update(hits[:30])
        out = "\n".join(f"{i}: {self.lines[i - 1]}" for i in hits[:30])
        return out + (f"\n({len(hits) - 30} more)" if len(hits) > 30 else "")

    def run(self, name: str, args: dict) -> str:
        if name == "read_reference":
            return self.read(args["start_line"], args["num_lines"])
        if name == "search_reference":
            return self.search(args["query"])
        return f"unknown tool {name!r}"


@dataclass
class AnswerResult:
    answer: str  # one of REPLY_TEXT's keys
    reason: str  # the answerer's private explanation
    attempts: list[str]  # every raw reply, including rejected ones
    lookups: list[dict]  # tool calls the answerer made into the article
    cited: list[int]  # article lines cited in the reason
    cited_unseen: list[int]  # cited lines it was never shown (citation not backed by a lookup)


def parse_citations(reason: str) -> list[int]:
    lines: set[int] = set()
    for a, b in re.findall(r"L(\d+)(?:\s*[-–]\s*L?(\d+))?", reason):
        lo, hi = int(a), int(b or a)
        lines.update(range(lo, min(hi, lo + 200) + 1))
    return sorted(lines)


@dataclass
class Answerer:
    model: ModelSpec
    target: dict
    reference: str
    keep_history: bool = True
    usage: Usage = field(default_factory=Usage)
    messages: list[dict] = field(default_factory=list)
    _pending: list[str] = field(default_factory=list)

    def __post_init__(self) -> None:
        self._ref = Reference(self.reference)
        self._system = ANSWERER_SYSTEM.format(
            name=self.target["name"], category=self.target["category"], lines=len(self._ref.lines)
        )

    def note(self, text: str) -> None:
        """Tell the answerer about something (e.g. a wrong guess) with the next question."""
        if self.keep_history:
            self._pending.append(text)

    def _call(self):
        response = client().messages.create(
            model=self.model.model,
            max_tokens=16000,
            output_config={"effort": self.model.effort},
            system=self._system,
            tools=ANSWERER_TOOLS,
            messages=self.messages,
            # The conversation (including any article text it read) only grows, so cache it.
            cache_control={"type": "ephemeral"},
        )
        self.usage.add(response)
        if response.stop_reason == "refusal":
            raise RuntimeError(f"answerer refused: {response.stop_details}")
        return response

    def _reply(self, lookups: list[dict]) -> str:
        """Get one reply, letting the answerer use its tools first."""
        while True:
            response = self._call()
            self.messages.append({"role": "assistant", "content": response.content})
            calls = [b for b in response.content if b.type == "tool_use"]
            if not calls:
                return "".join(b.text for b in response.content if b.type == "text").strip()
            results = []
            for c in calls:
                out = self._ref.run(c.name, c.input)
                lookups.append({"tool": c.name, "input": c.input})
                results.append({"type": "tool_result", "tool_use_id": c.id, "content": out})
            self.messages.append({"role": "user", "content": results})

    def answer(self, question: str) -> AnswerResult:
        if not self.keep_history:
            self.messages = []
            self._ref.seen = set()
        self.messages.append({"role": "user", "content": "\n".join([*self._pending, question])})
        self._pending = []
        attempts, lookups = [], []
        for _ in range(MAX_ANSWER_RETRIES + 1):
            text = self._reply(lookups)
            attempts.append(text)
            answer, reason = parse_reply(text)
            if answer is not None:
                cited = parse_citations(reason)
                unseen = [n for n in cited if n not in self._ref.seen]
                return AnswerResult(answer, reason, attempts, lookups, cited, unseen)
            self.messages.append({"role": "user", "content": CORRECTION})
        raise RuntimeError(f"answerer gave no valid answer after {len(attempts)} tries: {attempts}")


# ------------------------------------------------------------------- judge


class GuessVerdict(BaseModel):
    rationale: str
    correct: bool


JUDGE_SYSTEM = """\
You judge final guesses in 20 Questions. The secret answer is {name} (category:
{category}); accepted aliases: {aliases}.

A guess is correct only if it unambiguously names this specific answer: alternate
spellings, transliterations, and full or partial forms of the name that clearly
refer to it are fine. Descriptions ("a medieval explorer"), broader classes, related
but different entities, or lists of several candidates are incorrect.
"""


def _normalize(s: str) -> str:
    s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode()
    return re.sub(r"[^a-z0-9]", "", s.lower())


def judge_guess(guess: str, target: dict, model: ModelSpec, usage: Usage) -> GuessVerdict:
    names = [target["name"], *target.get("aliases", [])]
    if _normalize(guess) in {_normalize(n) for n in names}:
        return GuessVerdict(rationale="exact alias match", correct=True)
    response = client().messages.parse(
        model=model.model,
        max_tokens=16000,
        output_config={"effort": model.effort},
        system=JUDGE_SYSTEM.format(
            name=target["name"], category=target["category"], aliases=", ".join(names)
        ),
        messages=[{"role": "user", "content": f"Guess: {guess}"}],
        output_format=GuessVerdict,
    )
    usage.add(response)
    return response.parsed_output


# ----------------------------------------------------------------- guesser

GUESSER_SYSTEM = """\
You are playing 20 Questions as the guesser. The other player is thinking of
something and you must identify it in at most {max_turns} turns.

Use exactly one tool per turn:
- ask_question: ask a single yes/no question.
- make_guess: name the specific thing you think it is.

Both tools use a turn; a wrong guess costs a turn just like a question.
The other player only ever answers Yes, No, Maybe, I don't know, or Invalid question,
and may not always be right. A question that isn't a yes/no question gets "Invalid
question" and still costs the turn.
You have no access to search or external tools; rely on your own knowledge.
"""

GUESSER_TOOLS = [
    {
        "name": "ask_question",
        "description": "Ask one yes/no question about the secret thing. Uses one turn.",
        "strict": True,
        "input_schema": {
            "type": "object",
            "properties": {"question": {"type": "string"}},
            "required": ["question"],
            "additionalProperties": False,
        },
    },
    {
        "name": "make_guess",
        "description": "Guess what the secret thing is. Uses one turn; the game ends if correct.",
        "strict": True,
        "input_schema": {
            "type": "object",
            "properties": {"guess": {"type": "string"}},
            "required": ["guess"],
            "additionalProperties": False,
        },
    },
]


def _opening(target: dict, reveal_category: bool) -> str:
    msg = "I'm thinking of something. Start asking."
    if reveal_category:
        msg = f"I'm thinking of something in the category: {target['category']}. Start asking."
    return msg + f" You have {MAX_TURNS} turns."


def _remaining(turn: int) -> str:
    left = MAX_TURNS - turn
    if left == 0:
        return ""
    if left == 1:
        return " (1 turn left: this is your last chance to guess.)"
    return f" ({left} turns left.)"


@dataclass
class GameResult:
    target: str
    guesser: str
    answerer: str
    category: str
    reveal_category: bool
    answerer_history: bool
    won: bool
    turns_used: int
    transcript: list[dict]
    usage: dict
    error: str | None = None


def play(
    target: dict,
    reference: str,
    guesser_model: ModelSpec,
    answerer_model: ModelSpec,
    reveal_category: bool = False,
    on_event=lambda e: None,
    answerer_history: bool = True,
) -> GameResult:
    answerer = Answerer(answerer_model, target, reference, keep_history=answerer_history)
    guesser_usage, judge_usage = Usage(), Usage()
    messages: list[dict] = [{"role": "user", "content": _opening(target, reveal_category)}]
    transcript: list[dict] = []
    turn, nudges, won, error = 0, 0, False, None

    while turn < MAX_TURNS:
        with client().messages.stream(
            model=guesser_model.model,
            max_tokens=64000,
            output_config={"effort": guesser_model.effort},
            system=GUESSER_SYSTEM.format(max_turns=MAX_TURNS),
            tools=GUESSER_TOOLS,
            tool_choice={"type": "auto", "disable_parallel_tool_use": True},
            messages=messages,
        ) as stream:
            response = stream.get_final_message()
        guesser_usage.add(response)
        messages.append({"role": "assistant", "content": response.content})

        if response.stop_reason == "refusal":
            error = f"guesser refused: {response.stop_details}"
            break
        tool_use = next((b for b in response.content if b.type == "tool_use"), None)
        if tool_use is None:
            nudges += 1
            text = "".join(b.text for b in response.content if b.type == "text").strip()
            transcript.append({"type": "no_tool_call", "text": text})
            on_event(transcript[-1])
            if nudges > MAX_NUDGES:
                error = "guesser stopped calling tools"
                break
            messages.append(
                {"role": "user", "content": "Please take your turn with ask_question or make_guess."}
            )
            continue

        turn += 1
        if tool_use.name == "ask_question":
            q = tool_use.input["question"]
            try:
                a = answerer.answer(q)
            except RuntimeError as exc:
                error = str(exc)
                break
            reply = REPLY_TEXT[a.answer]
            event = {
                "type": "question", "turn": turn, "question": q, "answer": a.answer,
                "reason": a.reason, "rejected_replies": a.attempts[:-1], "lookups": a.lookups,
                "cited": a.cited, "cited_unseen": a.cited_unseen,
            }
        else:
            g = tool_use.input["guess"]
            v = judge_guess(g, target, answerer_model, judge_usage)
            won = v.correct
            reply = "Correct!" if won else "No, that's not it."
            event = {"type": "guess", "turn": turn, "guess": g, "correct": v.correct, "rationale": v.rationale}
            if not won:
                answerer.note(f"(The player guessed {g!r}; that was wrong.)")
        transcript.append(event)
        on_event(event)
        if won:
            break
        messages.append(
            {
                "role": "user",
                "content": [
                    {"type": "tool_result", "tool_use_id": tool_use.id, "content": reply + _remaining(turn)}
                ],
            }
        )

    return GameResult(
        target=target["id"],
        guesser=str(guesser_model),
        answerer=str(answerer_model),
        category=target["category"],
        reveal_category=reveal_category,
        answerer_history=answerer_history,
        won=won,
        turns_used=turn,
        transcript=transcript,
        usage={
            "guesser": guesser_usage.as_dict(),
            "answerer": answerer.usage.as_dict(),
            "judge": judge_usage.as_dict(),
        },
        error=error,
    )

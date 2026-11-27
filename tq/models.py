"""Model specs and the provider client.

A model is written as `provider:model_id[@effort]`, e.g.
`anthropic:claude-opus-5-5@medium` or `anthropic:claude-haiku-5-5@low`.
Only the Anthropic provider exists so far; other providers plug in here.
"""

from __future__ import annotations

from dataclasses import dataclass
from functools import cache

import anthropic

DEFAULT_EFFORT = "medium"


@dataclass(frozen=True)
class ModelSpec:
    provider: str
    model: str
    effort: str = DEFAULT_EFFORT

    @classmethod
    def parse(cls, spec: str) -> "ModelSpec":
        provider, sep, rest = spec.partition(":")
        if not sep:
            provider, rest = "anthropic", spec
        model, _, effort = rest.partition("@")
        if provider != "anthropic":
            raise NotImplementedError(f"provider {provider!r} not implemented yet")
        return cls(provider, model, effort or DEFAULT_EFFORT)

    def __str__(self) -> str:
        return f"{self.provider}:{self.model}@{self.effort}"


@cache
def client() -> anthropic.Anthropic:
    return anthropic.Anthropic()


class Usage:
    """Running token tally per role."""

    def __init__(self) -> None:
        self.input_tokens = 0
        self.output_tokens = 0
        self.calls = 0

    def add(self, response) -> None:
        self.calls += 1
        self.input_tokens += response.usage.input_tokens
        self.output_tokens += response.usage.output_tokens

    def as_dict(self) -> dict:
        return {"calls": self.calls, "input_tokens": self.input_tokens, "output_tokens": self.output_tokens}

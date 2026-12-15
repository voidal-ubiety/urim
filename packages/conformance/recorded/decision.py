"""A ticket classifier for offline CLI comparisons."""

import json
from pathlib import Path

from urim import (
    Choice,
    Issue,
    Noul,
    Provider,
    QuestionOption,
    define_decision,
    json_schema_adapter,
)

routing = json.loads(Path(__file__).with_name("routing.json").read_bytes())

team = Choice(
    id="team",
    instructions="Choose the team.",
    options=(
        QuestionOption("billing", "Payments and invoices"),
        QuestionOption("technical", "Application or integration problems"),
        QuestionOption("fraud", "Suspected fraudulent activity"),
    ),
)
urgent = Noul(id="urgent", instructions="Does the ticket need urgent handling?")
schema = json_schema_adapter(
    {
        "type": "object",
        "properties": {"text": {"type": "string"}},
        "required": ["text"],
    },
    lambda value: (
        []
        if isinstance(value, dict) and isinstance(value.get("text"), str)
        else [Issue("text", "Expected a ticket")]
    ),
)

decision = define_decision(
    contract="support.triage",
    input=schema,
    questions=[team, urgent],
    tiers=[{"provider": Provider.TYPESAFE, "model": "jev-latest"}],
)

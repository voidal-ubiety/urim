from typing import Any, Literal, NamedTuple

from .boundary import json_name
from .validation import is_json_value


class RequestIssue(NamedTuple):
    type: Literal["invalid_input", "invalid_definition"]
    message: str


def decision_request_issue(v: Any) -> RequestIssue | None:
    message = "invalid compiled request JSON/family/model/state"
    if not isinstance(v, dict):
        return RequestIssue("invalid_definition", message)
    if not is_json_value(v):
        # Validate the state at the same nesting depth it has inside the request.
        invalid_input = "state" in v and not is_json_value({"state": v["state"]})
        return RequestIssue("invalid_input" if invalid_input else "invalid_definition", message)
    if not isinstance(v.get("state"), dict):
        return RequestIssue("invalid_input", message)
    if v.get("family") not in ("systemone", "decisions") or not isinstance(v.get("model"), str) or not v["model"]:
        return RequestIssue("invalid_definition", message)

    def safe(x: Any) -> bool:
        if type(x) in (int, float):
            return bool(x != int(x) or abs(x) <= 2**53 - 1)
        if isinstance(x, list):
            return all(safe(item) for item in x)
        if isinstance(x, dict):
            return all(safe(item) for item in x.values())
        return True

    if not safe(v["state"]):
        return RequestIssue("invalid_input", "state contains an unsafe integer")
    issue = _definition_issue(v)
    return None if issue is None else RequestIssue("invalid_definition", issue)


def _definition_issue(v: dict[str, Any]) -> str | None:
    if v.get("acceptance") not in ("strict", "partial") or type(v.get(json_name("capture_raw"))) is not bool:
        return "invalid acceptance or raw capture setting"
    qs = v.get("questions")
    if not isinstance(qs, list) or not 1 <= len(qs) <= 400:
        return "invalid questions"
    seen = set()
    for q in qs:
        if (
            not isinstance(q, dict)
            or not isinstance(q.get("id"), str)
            or not q["id"]
            or q["id"] in seen
            or not isinstance(q.get("instructions"), str)
        ):
            return "invalid or duplicate question ID/instructions"
        seen.add(q["id"])
        if q.get("kind") == "binary":
            c = q.get("criteria")
            if "criteria" not in q or (
                c is not None
                and (not isinstance(c, dict) or not isinstance(c.get("yes"), str) or not isinstance(c.get("no"), str))
            ):
                return f'question "{q["id"]}": invalid binary criteria'
            if v["family"] == "decisions" and c is not None:
                return f'question "{q["id"]}": separate binary criteria unsupported'
        else:
            if q.get("kind") not in ("choice", "ordinal"):
                return f'question "{q["id"]}": unsupported kind'
            options = q.get("options" if q["kind"] == "choice" else "levels")
            if not isinstance(options, list) or not 2 <= len(options) <= (255 if q["kind"] == "choice" else 10):
                return f'question "{q["id"]}": invalid option count'
            ids = set()
            for o in options:
                if (
                    not isinstance(o, dict)
                    or not isinstance(o.get("id"), str)
                    or not o["id"]
                    or o["id"] in ids
                    or not isinstance(o.get("description"), str)
                ):
                    return f'question "{q["id"]}": invalid or duplicate option'
                ids.add(o["id"])
    return None

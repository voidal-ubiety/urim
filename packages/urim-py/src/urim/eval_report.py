"""Markdown and Cartesian SVG views of saved evaluation observations."""

from __future__ import annotations

import math
import re
from collections.abc import Sequence
from dataclasses import dataclass
from html import escape
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.parse import quote

from .canonical import sha256
from .eval_analysis import inspect_command
from .jsonfmt import stringify

if TYPE_CHECKING:
    from .cli import CliIo
    from .routing import RoutingTarget

_GLYPHS = ("o", "<>", "[]", "+")


def _text(value: Any) -> str:
    if value is None:
        return "unknown"
    if type(value) in (int, float):
        return stringify(value)
    single_line = re.sub(r"[\r\n\t]+", " ", str(value))
    return re.sub(r"[&<>|\\`\[\]*_!#]", lambda match: f"&#{ord(match[0])};", single_line)


def _table(header: Sequence[str], rows: Sequence[Sequence[str]]) -> list[str]:
    def row(cells: Sequence[str]) -> str:
        return f"| {' | '.join(cells)} |"

    return [
        row(header),
        row([":---:" if title == "Marker" else ":---" for title in header]),
        *(row(cells) for cells in rows),
        "",
    ]


@dataclass(frozen=True)
class Marker:
    model: str
    glyph: str
    shape: int
    color: str


@dataclass(frozen=True)
class Point:
    x: float
    y: float
    x_literal: str
    marker: Marker
    label: str


def _markers(targets: Sequence[dict[str, Any]], configured: Sequence[RoutingTarget]) -> dict[str, Marker]:
    markers = {}
    for i, target in enumerate(targets, 1):
        source = [
            entry.tier_id
            for entry in configured
            if entry.capability is not None and entry.capability.provider == target["provider"]
        ]
        shape = source.index(target["target"]) % len(_GLYPHS)
        markers[target["target"]] = Marker(f"M{i}", _GLYPHS[shape], shape, "#" + sha256(target["provider"])[7:13])
    return markers


def _scatter(points: Sequence[Point], x_axis: str, axis: str, y_max: int) -> str:
    x_max = max(1e-12, *(point.x for point in points))
    left, top, width, height = 108, 36, 480, 216
    base = top + height
    ticks = []
    for i in range(6):
        x, y = stringify(left + width * i / 5), stringify(base - height * i / 5)
        money = stringify(float(f"{x_max * i / 5:.6g}"))
        level = stringify(float(f"{y_max * i / 5:.6g}"))
        ticks.append(
            f'<path d="M{x} {base}v6 M{left} {y}h-6"/>'
            f'<text x="{x}" y="{base + 23}" text-anchor="middle">{money}</text>'
            f'<text x="{left - 10}" y="{stringify(float(y) + 4)}" text-anchor="end">{level}</text>'
        )

    shapes = (
        '<circle r="5"/>',
        '<path d="M0 -7 L7 0 L0 7 L-7 0Z"/>',
        '<rect x="-5" y="-5" width="10" height="10"/>',
        '<path d="M-6 0H6 M0 -6V6" fill="none"/>',
    )
    observations = []
    for point in points:
        cx, cy = stringify(left + width * (point.x / x_max)), stringify(base - height * (point.y / y_max))
        y = stringify(point.y)
        marker = point.marker
        observations.append(
            f'<g transform="translate({cx} {cy})" data-x="{point.x_literal}" data-y="{y}" '
            f'data-model="{marker.model}" fill="{marker.color}" stroke="{marker.color}">'
            f"<title>{escape(point.label)} ({point.x_literal}, {y})</title>{shapes[marker.shape]}</g>"
        )
    description = f"{x_axis} versus {axis}. {len(points)} observations. Overlapping points retain the same coordinates."
    return "\n".join(
        [
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 680 320" role="img" aria-labelledby="title desc">',
            f'<title id="title">Provider comparison scatter</title><desc id="desc">{escape(description)}</desc>',
            '<rect width="680" height="320" fill="white"/><g fill="#293846" stroke="none" '
            'font-family="sans-serif" font-size="12">',
            f'<path d="M{left} {top}V{base}H{left + width}" fill="none" stroke="#536376"/>',
            '<style>path[d*="v6"]{stroke:#536376}</style>',
            *ticks,
            f'<text x="{left + width // 2}" y="307" text-anchor="middle">{escape(x_axis)}</text>',
            f'<text x="18" y="144" transform="rotate(-90 18 144)" text-anchor="middle">{escape(axis)}</text></g>',
            *observations,
            "</svg>",
            "",
        ]
    )


def _question_groups(
    rows: Sequence[dict[str, Any]],
) -> dict[tuple[str, str], list[tuple[dict[str, Any], dict[str, Any]]]]:
    groups: dict[tuple[str, str], list[tuple[dict[str, Any], dict[str, Any]]]] = {}
    for trial in rows:
        for question in trial["questions"]:
            groups.setdefault((trial["case_id"], question["id"]), []).append((trial, question))
    return groups


def _plot_inputs(
    entries: Sequence[tuple[dict[str, Any], dict[str, Any]]], legend: dict[str, Marker], y_max: int
) -> dict[str, list[Point]]:
    currencies: dict[str, list[Point]] = {}
    for trial, answer in entries:
        cost = None if trial["request"] is None else trial["request"]["cost"]
        y = answer["native_value"]
        if (
            answer["kind"] == "choice"
            or y_max <= 0
            or type(y) not in (int, float)
            or not 0 <= y <= y_max
            or cost is None
            or cost["amount"] is None
            or cost["currency"] is None
        ):
            continue
        x = float(cost["amount"])
        if not math.isfinite(x):
            continue
        marker = legend[trial["target"]]
        returned = trial["model"]["returned"] or trial["model"]["requested"]
        label = f"{marker.model} {returned} repeat {trial['repeat']}"
        currencies.setdefault(cost["currency"], []).append(Point(x, y, cost["amount"], marker, label))
    return currencies


def write_markdown(
    io: CliIo,
    path: str,
    report_path: str,
    mode: str,
    rows: Sequence[dict[str, Any]],
    summary: dict[str, Any],
    configured: Sequence[RoutingTarget],
) -> None:
    legend = _markers(summary["targets"], configured)
    target_rows = []
    for target in summary["targets"]:
        marker = legend[target["target"]]
        target_rows.append(
            [
                _text(marker.glyph),
                marker.model,
                _text(target["provider"]),
                _text(target["requested_model"]),
                _text(target["target"]),
                f"{target['answered']}/{target['planned']}",
            ]
        )
    lines = [
        "# Provider comparison",
        "",
        f"Mode: {mode}. Answered {summary['answered']}/{summary['planned']} trials.",
        "",
        f"Errors: {summary['error']}. Skipped: {summary['skipped']}. "
        f"Missing recordings: {summary['missing_recording']}. "
        f"Missing credentials: {summary['missing_credentials']}.",
        "",
        *_table(["Marker", "Model", "Provider", "Requested model", "Target", "Answered"], target_rows),
        "The marker and model key identify the configured target. Returned models and resolved revisions "
        "are shown per trial. Categorical selections are listed in the tables.",
        "",
    ]
    report = Path(path)

    def write_chart(id: str, points: list[Point], x_axis: str, y_axis: str, y_max: int) -> None:
        image = f"{report.name}.{id}.svg"
        io.write_text(str(report.with_name(image)), _scatter(points, x_axis, y_axis, y_max))
        lines.extend([f"![{_text(x_axis)} vs. {_text(y_axis)}](<{quote(image, safe='')}>)", ""])

    action = summary["action"]
    lines.extend(
        [
            "## Dataset comparison",
            "",
            f"Action question: {_text(action['id'])}. Grader: {_text(action['grader'])}. "
            f"Baseline: {_text(action['baseline'])}.",
            "",
        ]
    )
    dataset: dict[str, list[Point]] = {}
    dataset_rows = []
    for row in summary["dataset"]:
        marker = legend[row["target"]]
        estimate, currency = row["estimate_per1000"], row["currency"]
        rate = row["labeled_match_rate"]
        if estimate is not None and currency is not None and rate is not None:
            label = f"{marker.model} {row['target']}, {row['matches']}/{row['comparable_labels']} matched"
            dataset.setdefault(currency, []).append(Point(float(estimate), rate * 100, estimate, marker, label))
        dataset_rows.append(
            [
                _text(marker.glyph),
                marker.model,
                f"{row['matches']}/{row['comparable_labels']}",
                "unavailable" if rate is None else f"{100 * rate:.2f}%",
                str(row["labeled"]),
                f"{row['priced_requests']}/{row['case_trials']}",
                _text(None if row["known_subtotal"] is None else f"{row['known_subtotal']} {currency}"),
                _text(None if estimate is None else f"{estimate} {currency}"),
            ]
        )
    for index, (currency, points) in enumerate(dataset.items(), 1):
        write_chart(
            f"dataset-{index}",
            points,
            f"Estimated cost per 1,000 case trials ({currency})",
            "Labeled action match rate (%)",
            100,
        )
    lines.extend(
        _table(
            [
                "Marker",
                "Model",
                "Matches / comparable",
                "Match rate",
                "Labeled",
                "Price coverage",
                "Known subtotal",
                "Cost per 1,000",
            ],
            dataset_rows,
        )
    )
    lines.extend(
        [
            "## Changes from baseline",
            "",
            *_table(
                ["Model", "Improved", "Regressed", "Stayed wrong", "Unchanged", "Noncomparable"],
                [
                    [legend[row["target"]].model, *(str(count) for count in row["counts"].values())]
                    for row in action["comparisons"]
                ],
            ),
            *_table(
                ["Model", "Case", "Repeat", "Expected", "Baseline", "Observed", "Grade"],
                [
                    [
                        legend[row["target"]].model,
                        _text(change["case_id"]),
                        str(change["repeat"]),
                        _text(change["expected"]),
                        _text(change["before"]),
                        _text(change["after"]),
                        _text(change["disposition"]),
                    ]
                    for row in action["comparisons"]
                    for change in row["changes"]
                ],
            ),
        ]
    )
    lines.extend(
        [
            "## Repeats and named mistakes",
            "",
            *_table(
                ["Model", "Case", "Observed / planned", "Stability", "Action frequencies"],
                [
                    [
                        legend[row["target"]].model,
                        _text(repeat["case_id"]),
                        f"{repeat['observed']}/{repeat['scheduled']}",
                        _text(repeat["stability"]),
                        ", ".join(f"{_text(entry['action'])}: {entry['count']}" for entry in repeat["frequencies"])
                        or "unavailable",
                    ]
                    for row in action["targets"]
                    for repeat in row["repeats"]
                ],
            ),
            *_table(
                ["Model", "Mistake", "Count"],
                [
                    [legend[row["target"]].model, _text(mistake["name"]), str(mistake["count"])]
                    for row in action["targets"]
                    for mistake in row["mistakes"]
                ],
            ),
        ]
    )
    chart = 0
    for (case_id, question_id), entries in _question_groups(rows).items():
        question = entries[0][1]
        expected = "unlabeled" if question["expected"] is None else _text(question["expected"])
        lines.extend(
            [
                f"## {_text(case_id)} / {_text(question_id)}",
                "",
                _text(question["text"]),
                "",
                f"Expected: {expected}.",
                "",
            ]
        )
        command = inspect_command(report_path, case_id).replace("\r", "").replace("\n", "")
        lines.extend(["```sh", command, "```", ""])
        binary = question["kind"] == "binary"
        axis = "Native probability of yes (0 to 1)" if binary else "Native ordinal score (level index)"
        y_max = 1 if binary else len(question["labels"]) - 1
        for currency, points in _plot_inputs(entries, legend, y_max).items():
            chart += 1
            write_chart(f"scatter-{chart}", points, f"Estimated request cost ({currency})", axis, y_max)

        question_rows = []
        for trial, item in entries:
            marker = legend[trial["target"]]
            confidence = item["confidence"]
            confidence_text = (
                "unknown"
                if confidence is None or confidence["value"] is None
                else (f"{stringify(confidence['value'])} ({confidence['source'] or 'unknown source'})")
            )
            error = "" if trial["error"] is None else f" / {trial['error']['code']}"
            match = "unavailable" if item["match"] is None else "yes" if item["match"] else "no"
            native = item["native_value"]
            question_rows.append(
                [
                    _text(marker.glyph),
                    marker.model,
                    str(trial["repeat"]),
                    _text(trial["model"]["returned"]),
                    _text(trial["model"]["resolved"]),
                    _text(f"{trial['status']} / {item['status']}{error}"),
                    _text(item["selected"]),
                    stringify(native) if type(native) in (int, float) else _text(native),
                    _text(confidence_text),
                    match,
                ]
            )
        lines.extend(
            _table(
                [
                    "Marker",
                    "Model",
                    "Repeat",
                    "Returned model",
                    "Revision",
                    "Trial / question",
                    "Checked",
                    "Native",
                    "Confidence",
                    "Match",
                ],
                question_rows,
            )
        )
    request_rows = []
    for row in rows:
        request = row["request"]
        if request is None:
            continue
        marker = legend[row["target"]]
        usage, cost, timing = request["usage"], request["cost"], request["timing"]
        rate_table = cost["price_table"]
        request_rows.append(
            [
                _text(marker.glyph),
                marker.model,
                _text(row["case_id"]),
                str(row["repeat"]),
                _text(usage["input_tokens"]),
                _text(cost["per_m_input_tokens"]),
                _text(usage["output_tokens"]),
                _text(cost["per_m_output_tokens"]),
                _text(cost["reason"] if cost["amount"] is None else f"{cost['amount']} {cost['currency']}"),
                _text(None if rate_table is None else f"{rate_table['id']} ({rate_table['as_of']})"),
                _text(cost["price_source"]),
                _text(timing["elapsed_ms"]),
                _text(timing["source"]),
            ]
        )
    cost = summary["estimated_cost"]
    subtotal = ", ".join(_text(f"{total['amount']} {total['currency']}") for total in cost["totals"]) or "unavailable"
    lines.extend(
        [
            "## Request usage and price",
            "",
            "Usage and estimated price are listed once per request. Actual billing is unknown.",
            "",
            *_table(
                [
                    "Marker",
                    "Model",
                    "Case",
                    "Repeat",
                    "Input tokens",
                    "Input rate / 1M",
                    "Output tokens",
                    "Output rate / 1M",
                    "Estimated cost",
                    "Rate table",
                    "Source",
                    "Full body ms",
                    "Timing source",
                ],
                request_rows,
            ),
            f"Known subtotal: {subtotal}. {cost['known_requests']} priced, {cost['unknown_requests']} unknown.",
            "",
            "## Response time",
            "",
            "Completed response bodies only. Median uses the midpoint of the middle values and p95 uses nearest rank.",
            "",
            *_table(
                ["Timing source", "n", "Median ms", "p95 ms"],
                [
                    [
                        _text(population["source"]),
                        str(population["n"]),
                        _text(population["median_ms"]),
                        _text(population["p95_ms"]),
                    ]
                    for population in summary["latency"]["populations"]
                ],
            ),
            f"Requests with unavailable completed-body timing: {summary['latency']['unknown']}.",
            "",
            "## Pairwise disagreement",
            "",
            *_table(
                ["Left", "Right", "Disagreements", "Comparable", "Scheduled"],
                [
                    [
                        legend[pair["left"]].model,
                        legend[pair["right"]].model,
                        str(pair["disagreements"]),
                        str(pair["comparable_pairs"]),
                        str(pair["scheduled_pairs"]),
                    ]
                    for pair in summary["pairs"]
                ],
            ),
        ]
    )
    io.write_text(path, "\n".join(lines) + "\n")

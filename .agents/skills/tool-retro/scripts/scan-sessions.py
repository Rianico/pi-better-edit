# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Scan pi-coding-agent JSONL session logs for pi-better-edit errors and friction."""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

TARGET_TOOLS = ("read", "edit", "undo_last_edit", "bash")

# Structured error and warning headers emitted by pi-better-edit (e.g. [E_BAD_PAYLOAD], [W_TEXT_REF_HINT]).
BRACKETED_ERROR_CODE_RE = re.compile(r"\[(E_[A-Z0-9_]+)\]")
BRACKETED_WARNING_CODE_RE = re.compile(r"\[(W_[A-Z0-9_]+)\]")
ERROR_CODE_RE = re.compile(r"\b(E_[A-Z0-9_]+)\b")
DOMAIN_CODES = frozenset(
    {
        "E_ACCESS",
        "E_BAD_PAYLOAD",
        "E_BATCH_ABORT",
        "E_EMPTY_RANGE",
        "E_FOREIGN_ANCHOR",
        "E_INTERNAL_INVARIANT",
        "E_LARGE_FILE",
        "E_LITERAL",
        "E_LOSSY_TEXT",
        "E_MALFORMED_ANCHOR",
        "E_NOOP_LOOP",
        "E_NOT_FOUND",
        "E_STALE_ANCHOR",
        "E_STALE_RANGE",
        "E_SUSPICIOUS_TEXT",
        "E_TARGET_LOST",
        "E_UNDO_REVERT_FAILED",
        "E_UNDO_STALE",
        "E_UNDO_UNAVAILABLE",
        "E_UNKNOWN",
        "E_UNKNOWN_ANCHOR",
        "E_UNSERVED_RANGE",
        "E_UNSUPPORTED_FILE",
        "E_UNVERIFIED_RANGE",
    }
)

# Anchored line prefix emitted by read: 4-char hash + box-drawing vertical bar at line start.
HASH_BAR_LINE_RE = re.compile(r"(?m)^[0-9A-Za-z]{4}│")
HASH_BAR_RE = re.compile(r"[0-9A-Za-z]{4}│")

WINDOW_WARNING_RE = re.compile(r"^\[Window warning:[^\]]*\]", re.MULTILINE)
NO_SYMBOLS_RE = re.compile(r"^\[No symbols found\.\]", re.MULTILINE)
SCHEMA_REJECT_RE = re.compile(
    r"^Validation failed for tool\b",
    re.MULTILINE,
)
# Read header emitted by src/file-content/served-header.ts:
# [/path/to/file (L1-916 of 6729; stopped at 50.0KB)]
# [/path/to/file (outline, L1-944 of 5245)]
# [/path/to/file (verbatim, L1-1058 of 6546; stopped at 50.0KB)]
READ_WINDOW_HEADER_RE = re.compile(
    r"^\[[^\]\n]*\(\s*(?:(?:verbatim|outline),\s*)?L\d+-\d+ of \d+(?:;\s*stopped at [^\)\]]+)?\)\]",
    re.MULTILINE,
)
READ_OUTLINE_HEADER_RE = re.compile(r"^\[[^\]\n]*\(\s*outline,\s*L\d+-\d+ of \d+", re.MULTILINE)
ABS_PATH_RE = re.compile(r"(?:/Users/[^/\s'\"]+|/home/[^/\s'\"]+|/tmp/[^\s'\"\])]+)")
BASH_VIEW_BANNER_RE = re.compile(r"^\[Bash view:\s", re.MULTILINE)
AT_ERROR_RE = re.compile(
    r"(Field \"at\"|\"at\" \([^\)]+\) requires|invalid\s+['\"]?at['\"]?|after/before|before/after)",
    re.IGNORECASE,
)
HOME_DIR = str(Path.home())


def anonymize_text(text: str, max_len: int = 180) -> str:
    """Redact local/temp paths and collapse whitespace for compact samples."""
    cleaned = text.replace(HOME_DIR, "~")
    cleaned = ABS_PATH_RE.sub(lambda m: anonymize_path(m.group(0)), cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if len(cleaned) > max_len:
        cleaned = cleaned[: max_len - 3] + "..."
    return cleaned


def anonymize_path(path: Any) -> str:
    if not isinstance(path, str) or not path:
        return "<unknown>"
    p = path.replace(HOME_DIR, "~")
    parts = Path(p).parts
    if len(parts) > 4:
        return ".../" + "/".join(parts[-3:])
    return p


def sanitize_bash_command(cmd: str) -> str:
    """Keep only leading command/subcommand shape without exposing paths or payloads."""
    tokens = cmd.strip().split()
    if not tokens:
        return "<bash>"
    head = os.path.basename(tokens[0])
    if head in {"cd", "env"} and len(tokens) > 1:
        for idx, tok in enumerate(tokens):
            if tok in {"&&", ";", "|"} and idx + 1 < len(tokens):
                head = os.path.basename(tokens[idx + 1])
                break
    return f"cmd:{head}"


def extract_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        chunks = []
        for item in content:
            if isinstance(item, dict) and item.get("type") == "text":
                val = item.get("text")
                if isinstance(val, str):
                    chunks.append(val)
        return "\n".join(chunks)
    return ""


def iter_anchor_fields(args: dict[str, Any]) -> list[tuple[str, str]]:
    """Collect string values from real edit/read anchor fields (including nested text_ref)."""
    found: list[tuple[str, str]] = []
    anchor_keys = {"anchor", "anchor_from", "anchor_to", "around_anchor"}

    def walk(obj: Any, prefix: str) -> None:
        if isinstance(obj, dict):
            for k, v in obj.items():
                path = f"{prefix}.{k}" if prefix else str(k)
                if k in anchor_keys and isinstance(v, str):
                    found.append((path, v))
                elif k == "anchors" and isinstance(v, list):
                    for idx, item in enumerate(v):
                        if isinstance(item, str):
                            found.append((f"{path}[{idx}]", item))
                elif isinstance(v, (dict, list)):
                    walk(v, path)
        elif isinstance(obj, list):
            for idx, item in enumerate(obj):
                walk(item, f"{prefix}[{idx}]")

    walk(args, "")
    return found


def has_hash_bar_in_text(args: dict[str, Any]) -> bool:
    """Return True if edit text/replacement lines start with a `HASH│` prefix."""
    text_keys = {"text", "new_text", "replace_with", "content", "replacement", "lines"}

    def walk(obj: Any) -> bool:
        if isinstance(obj, dict):
            for k, v in obj.items():
                if k in text_keys:
                    if isinstance(v, str) and HASH_BAR_LINE_RE.search(v):
                        return True
                    if isinstance(v, list) and any(
                        isinstance(x, str) and HASH_BAR_LINE_RE.search(x) for x in v
                    ):
                        return True
                elif isinstance(v, (dict, list)) and walk(v):
                    return True
        elif isinstance(obj, list):
            return any(walk(x) for x in obj)
        return False

    return walk(args)


def target_file_of(args: dict[str, Any]) -> str:
    for key in ("file", "path", "file_path", "filePath"):
        val = args.get(key)
        if isinstance(val, str) and val:
            return val
    return ""


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Scan pi-coding-agent JSONL session logs for pi-better-edit errors and friction."
    )
    parser.add_argument(
        "--sessions-dir",
        default="~/.pi/agent/sessions",
        help="Root directory containing JSONL session logs (default: ~/.pi/agent/sessions).",
    )
    parser.add_argument(
        "--days",
        type=float,
        default=14.0,
        help="Only scan JSONL files modified within the last N days (default: 14).",
    )
    parser.add_argument(
        "--tool",
        choices=("all", *TARGET_TOOLS),
        default="all",
        help="Limit output/stats to one tool (default: all).",
    )
    parser.add_argument(
        "--max-files",
        type=int,
        default=0,
        help="Optional cap on most-recent JSONL files to scan (0 = all matching).",
    )
    parser.add_argument(
        "--max-examples",
        type=int,
        default=2,
        help="Maximum anonymized examples per finding class (default: 2).",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Emit structured JSON instead of markdown/text summary.",
    )
    return parser.parse_args(argv)


def scan_sessions(
    sessions_dir: Path,
    days: float,
    tool_filter: str,
    max_files: int,
    max_examples: int,
) -> dict[str, Any]:
    cutoff = time.time() - (days * 86400.0)
    files: list[tuple[float, Path]] = []
    if sessions_dir.exists():
        for root, _, filenames in os.walk(sessions_dir):
            for name in filenames:
                if not name.endswith(".jsonl"):
                    continue
                path = Path(root) / name
                try:
                    mtime = path.stat().st_mtime
                except OSError:
                    continue
                if mtime >= cutoff:
                    files.append((mtime, path))
    files.sort(key=lambda pair: pair[0], reverse=True)
    if max_files > 0:
        files = files[:max_files]

    selected = set(TARGET_TOOLS) if tool_filter == "all" else {tool_filter}

    tool_calls: Counter[str] = Counter()
    tool_errors: Counter[str] = Counter()
    error_codes: Counter[str] = Counter()
    warning_codes: Counter[str] = Counter()
    signals: Counter[str] = Counter()
    examples: dict[str, list[dict[str, str]]] = defaultdict(list)

    def record_example(bucket: str, tool: str, target: str, note: str, model: str = "") -> None:
        if len(examples[bucket]) >= max_examples:
            return
        entry = {
            "tool": tool,
            "target": anonymize_path(target),
            "note": anonymize_text(note),
        }
        if model:
            entry["model"] = model
        examples[bucket].append(entry)

    files_scanned = 0
    files_with_parse_errors = 0
    malformed_lines = 0

    for _, path in files:
        files_scanned += 1
        pending_calls: dict[str, dict[str, Any]] = {}
        edit_fail_streak: Counter[str] = Counter()
        try:
            fh = path.open("r", encoding="utf-8", errors="replace")
        except OSError:
            files_with_parse_errors += 1
            continue

        with fh:
            for line in fh:
                try:
                    obj = json.loads(line)
                except json.JSONDecodeError:
                    malformed_lines += 1
                    continue
                if obj.get("type") != "message":
                    continue
                msg = obj.get("message")
                if not isinstance(msg, dict):
                    continue
                role = msg.get("role")
                content = msg.get("content")

                if role == "assistant" and isinstance(content, list):
                    model = str(msg.get("model") or "")
                    for part in content:
                        if not isinstance(part, dict) or part.get("type") != "toolCall":
                            continue
                        name = str(part.get("name") or "")
                        if name not in selected:
                            continue
                        call_id = str(part.get("id") or "")
                        args = part.get("arguments")
                        if not isinstance(args, dict):
                            args = {}
                        tool_calls[name] += 1
                        pending_calls[call_id] = {"name": name, "args": args, "model": model}

                        target = target_file_of(args)
                        if name == "read":
                            windows = args.get("windows")
                            if isinstance(windows, list):
                                for idx, win in enumerate(windows):
                                    if not isinstance(win, dict):
                                        continue
                                    if "around_anchor" in win and (
                                        "offset" in win or "limit" in win
                                    ):
                                        signals["read:around_anchor_with_window"] += 1
                                        record_example(
                                            "read:around_anchor_with_window",
                                            name,
                                            target,
                                            f"windows[{idx}] keys={sorted(win.keys())}",
                                            model,
                                        )
                                    elif "offset" in win and "limit" not in win:
                                        signals["read:offset_without_limit"] += 1
                                        record_example(
                                            "read:offset_without_limit",
                                            name,
                                            target,
                                            f"windows[{idx}] keys={sorted(win.keys())}",
                                            model,
                                        )
                            if "around_anchor" in args and ("offset" in args or "limit" in args):
                                signals["read:around_anchor_with_window"] += 1
                                record_example(
                                    "read:around_anchor_with_window",
                                    name,
                                    target,
                                    f"top-level keys={sorted(args.keys())}",
                                    model,
                                )
                            elif "offset" in args and "limit" not in args:
                                signals["read:offset_without_limit"] += 1
                                record_example(
                                    "read:offset_without_limit",
                                    name,
                                    target,
                                    f"top-level keys={sorted(args.keys())}",
                                    model,
                                )
                        elif name == "edit":
                            if args.get("dry_run") is True or args.get("dryRun") is True:
                                signals["edit:dry_run_call"] += 1
                                record_example(
                                    "edit:dry_run_call",
                                    name,
                                    target,
                                    f"keys={sorted(args.keys())}",
                                    model,
                                )
                            if has_hash_bar_in_text(args):
                                signals["edit:hash_bar_in_text"] += 1
                                record_example(
                                    "edit:hash_bar_in_text",
                                    name,
                                    target,
                                    "edit text/replacement contains HASH│ prefix",
                                    model,
                                )
                            for field_path, val in iter_anchor_fields(args):
                                if HASH_BAR_RE.search(val):
                                    signals["edit:hash_bar_in_anchor"] += 1
                                    record_example(
                                        "edit:hash_bar_in_anchor",
                                        name,
                                        target,
                                        f"{field_path}={val[:40]}",
                                        model,
                                    )
                                    break

                elif role == "toolResult":
                    name = str(msg.get("toolName") or "")
                    if name not in selected:
                        continue
                    call_id = str(msg.get("toolCallId") or "")
                    call = pending_calls.pop(call_id, {"name": name, "args": {}, "model": ""})
                    args = call["args"]
                    model = call["model"]
                    target = target_file_of(args)
                    is_error = bool(msg.get("isError"))
                    text = extract_text(content)

                    if is_error:
                        tool_errors[name] += 1

                    # Domain error codes: only count inside error results (avoid counting
                    # source files / grep output that merely mention E_* constants).
                    matched_codes: list[str] = []
                    if is_error:
                        bracketed = {
                            c for c in BRACKETED_ERROR_CODE_RE.findall(text) if c in DOMAIN_CODES
                        }
                        if bracketed:
                            matched_codes = sorted(bracketed)
                        elif name != "bash":
                            matched_codes = sorted(
                                {c for c in ERROR_CODE_RE.findall(text) if c in DOMAIN_CODES}
                            )
                        for code in matched_codes:
                            key = f"{name}:{code}"
                            error_codes[key] += 1
                            record_example(key, name, target, text, model)

                    if is_error and SCHEMA_REJECT_RE.search(text):
                        key = f"{name}:schema_rejection"
                        signals[key] += 1
                        record_example(key, name, target, text, model)

                    # Steering warnings (W_*) emitted in both error and non-error results.
                    if name != "bash":
                        for wcode in sorted(set(BRACKETED_WARNING_CODE_RE.findall(text))):
                            wkey = f"{name}:{wcode}"
                            warning_codes[wkey] += 1
                            record_example(wkey, name, target, text, model)

                    if name == "read":
                        lead = text[:600]
                        for m in WINDOW_WARNING_RE.finditer(lead):
                            w = m.group(0)
                            if "Anchor '" in w and "not found" in w:
                                bucket = "read:window_warning_anchor_not_found"
                            elif "outline mode" in w:
                                bucket = "read:window_warning_outline_ignored"
                            else:
                                bucket = "read:window_warning_other"
                            signals[bucket] += 1
                            record_example(bucket, name, target, w, model)
                        is_outline = args.get("mode") == "outline" or bool(
                            READ_OUTLINE_HEADER_RE.search(lead)
                        )
                        if is_outline and NO_SYMBOLS_RE.search(text[:1000]):
                            signals["read:no_symbols_found"] += 1
                            record_example(
                                "read:no_symbols_found",
                                name,
                                target,
                                lead[:140],
                                model,
                            )
                        if (
                            "limit" not in args
                            and "offset" not in args
                            and "windows" not in args
                            and "around_anchor" not in args
                            and not is_error
                            and READ_WINDOW_HEADER_RE.search(text[:300])
                        ):
                            if "stopped at " in text[:300]:
                                signals["read:omitted_window_byte_capped"] += 1
                                record_example(
                                    "read:omitted_window_byte_capped",
                                    name,
                                    target,
                                    text[:140],
                                    model,
                                )
                            else:
                                signals["read:omitted_limit_chunked"] += 1
                                record_example(
                                    "read:omitted_limit_chunked",
                                    name,
                                    target,
                                    text[:140],
                                    model,
                                )

                    elif name == "edit":
                        norm_target = os.path.normpath(target) if target else ""
                        if is_error:
                            if norm_target:
                                edit_fail_streak[norm_target] += 1
                                if edit_fail_streak[norm_target] == 2:
                                    signals["edit:repeated_fail_same_file"] += 1
                                    record_example(
                                        "edit:repeated_fail_same_file",
                                        name,
                                        target,
                                        text,
                                        model,
                                    )
                            if AT_ERROR_RE.search(text):
                                signals["edit:at_placement_error"] += 1
                                record_example("edit:at_placement_error", name, target, text, model)
                            if args.get("dry_run") is True or args.get("dryRun") is True:
                                signals["edit:dry_run_error"] += 1
                                record_example("edit:dry_run_error", name, target, text, model)
                        else:
                            if norm_target:
                                edit_fail_streak.pop(norm_target, None)

                    elif name == "undo_last_edit":
                        if is_error:
                            signals["undo_last_edit:refused_or_failed"] += 1
                            record_example(
                                "undo_last_edit:refused_or_failed", name, target, text, model
                            )

                    elif name == "bash":
                        if BASH_VIEW_BANNER_RE.search(text[:300]):
                            signals["bash:view_interception"] += 1
                            cmd = str(args.get("command") or "")
                            record_example(
                                "bash:view_interception",
                                name,
                                sanitize_bash_command(cmd),
                                text[:160],
                                model,
                            )

    return {
        "sessions_dir": anonymize_path(str(sessions_dir)),
        "days": days,
        "tool_filter": tool_filter,
        "files_scanned": files_scanned,
        "files_unreadable": files_with_parse_errors,
        "malformed_lines": malformed_lines,
        "tool_calls": dict(tool_calls),
        "tool_errors": dict(tool_errors),
        "error_codes": dict(error_codes.most_common()),
        "warning_codes": dict(warning_codes.most_common()),
        "signals": dict(signals.most_common()),
        "examples": {k: v for k, v in examples.items()},
    }


def format_report(data: dict[str, Any]) -> str:
    lines: list[str] = []
    lines.append(
        f"# Session Scan ({data['days']}d, {data['files_scanned']} files, tool={data['tool_filter']})"
    )
    if data["files_scanned"] == 0:
        lines.append("")
        lines.append("> Warning: 0 files matched. Check `--sessions-dir` and `--days`.")
    if data.get("files_unreadable") or data.get("malformed_lines"):
        lines.append(
            f"- Parse caveats: unreadable_files={data.get('files_unreadable', 0)}, "
            f"malformed_lines={data.get('malformed_lines', 0)}"
        )
    lines.append("")
    lines.append("## Tool Volume & Error Rates")
    for tool in TARGET_TOOLS:
        calls = data["tool_calls"].get(tool, 0)
        if calls == 0 and data["tool_filter"] not in ("all", tool):
            continue
        errs = data["tool_errors"].get(tool, 0)
        pct = (100.0 * errs / calls) if calls else 0.0
        lines.append(f"- `{tool}`: {calls} calls, {errs} errors ({pct:.1f}%)")

    lines.append("")
    lines.append("## Domain Error Codes (per tool call, non-additive with signals)")
    if data["error_codes"]:
        for key, count in data["error_codes"].items():
            lines.append(f"- `{key}`: {count}")
    else:
        lines.append("- (none)")

    lines.append("")
    lines.append("## Steering Warning Codes (`W_*`)")
    if data.get("warning_codes"):
        for key, count in data["warning_codes"].items():
            lines.append(f"- `{key}`: {count}")
    else:
        lines.append("- (none)")

    lines.append("")
    lines.append("## Friction & Design Signals (non-additive with error codes)")
    if data["signals"]:
        for key, count in data["signals"].items():
            lines.append(f"- `{key}`: {count}")
    else:
        lines.append("- (none)")

    examples = data.get("examples") or {}
    if examples:
        lines.append("")
        lines.append("## Anonymized Examples")
        keys = (
            list(data["error_codes"].keys())
            + list((data.get("warning_codes") or {}).keys())
            + list(data["signals"].keys())
        )
        for bucket in keys:
            items = examples.get(bucket)
            if not items:
                continue
            lines.append(f"### `{bucket}`")
            for item in items:
                model_part = f" [{item['model']}]" if item.get("model") else ""
                lines.append(f"- `{item['target']}`{model_part}: {item['note']}")

    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    sessions_dir = Path(os.path.expanduser(args.sessions_dir))
    data = scan_sessions(
        sessions_dir=sessions_dir,
        days=args.days,
        tool_filter=args.tool,
        max_files=args.max_files,
        max_examples=args.max_examples,
    )
    if args.json:
        json.dump(data, sys.stdout, indent=2, ensure_ascii=False)
        sys.stdout.write("\n")
    else:
        sys.stdout.write(format_report(data))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

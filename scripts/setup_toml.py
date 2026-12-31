"""Validate TOML and edit only the requested Codex server's source ranges."""

from bisect import bisect_left
from dataclasses import dataclass
import json
import re

from vendor.tomli import TOMLDecodeError, loads
from vendor.tomli._parser import TOML_WS, parse_key, parse_value, skip_chars


def _toml_string(value):
    return json.dumps(str(value), ensure_ascii=False).replace("\x7f", "\\u007f")


def _toml_key(value):
    return value if re.fullmatch(r"[a-zA-Z0-9_-]+", value) else _toml_string(value)


def _under(key, root):
    return key[:len(root)] == root


def _validated(text, label):
    try:
        return loads(text)
    except (TOMLDecodeError, OverflowError, RecursionError) as error:
        location = re.search(r"\(at line \d+, column \d+\)$", str(error))
        raise ValueError(f"{label} {location[0]}" if location else label) from None


@dataclass
class _Statement:
    key: tuple
    section: tuple
    start: int
    end: int
    value_start: int = -1
    value_end: int = -1

    @property
    def header(self):
        return self.value_start == -1


def _source_offsets(text):
    # Tomli tokenizes normalized CRLF. Convert its offsets back to the
    # original source so existing line endings and comments survive the edit.
    normalized = text.replace("\r\n", "\n")
    crlf = [match.start() - index for index, match in enumerate(re.finditer(r"\r\n", text))]

    def source_offset(offset):
        return offset + bisect_left(crlf, offset)

    return normalized, source_offset


def _statement_spans(text):
    normalized, source_offset = _source_offsets(text)
    rows = []
    section = ()
    cursor = 0
    while cursor < len(normalized):
        start = cursor
        cursor = skip_chars(normalized, cursor, TOML_WS)
        if cursor == len(normalized):
            break
        first = normalized[cursor]
        value_start = value_end = -1
        if first == "[":
            brackets = 2 if normalized.startswith("[[", cursor) else 1
            cursor = skip_chars(normalized, cursor + brackets, TOML_WS)
            cursor, section = parse_key(normalized, cursor)
            key = section
            cursor += brackets
        elif first not in "#\n":
            cursor, relative_key = parse_key(normalized, cursor)
            key = section + relative_key
            cursor = skip_chars(normalized, cursor + 1, TOML_WS)
            value_start = source_offset(cursor)
            cursor, _ = parse_value(normalized, cursor, float)
            value_end = source_offset(cursor)
        newline = normalized.find("\n", cursor)
        cursor = len(normalized) if newline < 0 else newline + 1
        if first not in "#\n":
            rows.append(_Statement(key, section, source_offset(start), source_offset(cursor),
                                   value_start, value_end))
    return rows


def _inline_members(source, start):
    text, source_offset = _source_offsets(source[start:])

    def absolute(offset):
        return start + source_offset(offset)

    members = []
    cursor = skip_chars(text, 1, TOML_WS)
    while text[cursor] != "}":
        key_end, key = parse_key(text, cursor)
        value_start = skip_chars(text, key_end + 1, TOML_WS)
        value_end, _ = parse_value(text, value_start, float)
        separator = skip_chars(text, value_end, TOML_WS)
        more = text[separator] == ","
        end = separator + 1 if more else value_end
        members.append(_Statement(key, (), absolute(cursor), absolute(end),
                                  absolute(value_start), absolute(value_end)))
        if not more:
            break
        cursor = skip_chars(text, end, TOML_WS)
    return members


def _inline_server(source, rows, target):
    row = next((item for item in rows if not item.header and _under(target, item.key)
                and source[item.value_start] == "{"), None)
    if row is None:
        return None
    prefix = target[len(row.key):]
    members = _inline_members(source, row.value_start)
    child = next((item for item in members if item.key == prefix and source[item.value_start] == "{"), None)
    if child:
        return child.value_start, (), _inline_members(source, child.value_start)
    return row.value_start, prefix, members


def _server_table(data, name):
    servers = data.get("mcp_servers", {})
    if not isinstance(servers, dict):
        raise ValueError('invalid Codex config: "mcp_servers" must be a table')
    return servers.get(name)


def _apply_edits(source, edits):
    for start, end, value in sorted(edits, key=lambda edit: edit[0], reverse=True):
        source = source[:start] + value + source[end:]
    return source


def upsert_toml_mcp(source, name, command, args):
    source = source.removeprefix("\ufeff")
    table = _server_table(_validated(source, "invalid TOML in existing configuration"), name)
    if table is not None and not isinstance(table, dict):
        raise ValueError(f"invalid Codex config: {name} must be a table")
    if table and "url" in table:
        raise ValueError(f"existing {name} uses URL transport; remove that entry before configuring stdio")
    target = ("mcp_servers", name)
    rows = _statement_spans(source)
    inline = _inline_server(source, rows, target)
    _, inline_prefix, fields = inline if inline else (None, target, rows)
    args = list(args)
    values = (("command", _toml_string(command)),
              ("args", f"[{', '.join(map(_toml_string, args))}]"))
    edits = []
    missing = []
    for field, value in values:
        row = next((item for item in fields if not item.header and item.key == inline_prefix + (field,)), None)
        if row:
            edits.append((row.value_start, row.value_end, value))
        else:
            missing.append((field, value))
    if missing and inline:
        at = fields[0].start if fields else inline[0] + 1
        assignments = [f"{'.'.join(map(_toml_key, inline_prefix + (field,)))} = {value}"
                       for field, value in missing]
        edits.append((at, at, ", ".join(assignments) + (", " if fields else "")))
    elif missing:
        newline = "\r\n" if "\r\n" in source else "\n"
        anchor = next((row for row in rows if row.header and row.key == target), None)
        if anchor is None:
            anchor = next((row for row in rows if not row.header and len(row.section) < len(target)
                           and len(row.key) > len(target) and _under(row.key, target)), None)
        prefix = target[len(anchor.section):] if anchor else ()
        assignments = [f"{'.'.join(map(_toml_key, prefix + (field,)))} = {value}"
                       for field, value in missing]
        if anchor:
            before = "" if source[anchor.end - 1] == "\n" else newline
            edits.append((anchor.end, anchor.end, before + newline.join(assignments) + newline))
        else:
            before = newline if source and not source.endswith("\n") else ""
            if source and not (source + before).endswith(newline + newline):
                before += newline
            header = f"[{'.'.join(map(_toml_key, target))}]"
            edits.append((len(source), len(source), before + newline.join([header, *assignments]) + newline))
    updated = _apply_edits(source, edits)
    label = f"cannot safely update {name} in this TOML layout"
    server = _server_table(_validated(updated, label), name)
    if not isinstance(server, dict) or server.get("command") != command or server.get("args") != args:
        raise ValueError(label)
    return updated


def remove_toml_mcp(source, name):
    original = source
    source = source.removeprefix("\ufeff")
    if _server_table(_validated(source, "invalid TOML in existing configuration"), name) is None:
        return {"changed": False, "text": original}
    target = ("mcp_servers", name)
    rows = _statement_spans(source)
    edits = [(row.start, row.end, "") for row in rows if _under(row.key, target)]
    root = next((row for row in rows if not row.header and row.key == ("mcp_servers",)
                 and source[row.value_start] == "{"), None)
    if root:
        last_kept = None
        for member in _inline_members(source, root.value_start):
            if member.key[0] == name:
                edits.append((member.start, member.end, ""))
            else:
                last_kept = member
        if last_kept and source[last_kept.end - 1] == ",":
            edits.append((last_kept.end - 1, last_kept.end, ""))
    updated = _apply_edits(source, edits)
    label = f"cannot safely remove {name} from this TOML layout"
    if _server_table(_validated(updated, label), name) is not None:
        raise ValueError(label)
    return {"changed": True, "text": updated if updated.strip() else ""}

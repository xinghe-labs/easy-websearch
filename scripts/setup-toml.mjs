import { parse } from "./vendor/smol-toml/parse.js";
import { extractValue } from "./vendor/smol-toml/extract.js";
import { parseKey } from "./vendor/smol-toml/struct.js";
import { skipVoid } from "./vendor/smol-toml/util.js";

const bareKey = /^[A-Za-z0-9_-]+$/;
const tomlString = (value) => JSON.stringify(String(value)).replaceAll("\x7f", "\\u007f");
const tomlKey = (value) => bareKey.test(value) ? value : tomlString(value);
const under = (key, root) => root.every((part, i) => key[i] === part);
const sameKey = (key, other) => key.length === other.length && under(key, other);
const isTable = (value) => value != null && Object.getPrototypeOf(value) === Object.prototype;

function validated(text, label) {
  try {
    return parse(text);
  } catch (error) {
    const location = error.line ? ` at line ${error.line}, column ${error.column}` : "";
    throw new Error(`${label}${location}`);
  }
}

// Reuse the TOML parser's token boundaries so table-shaped text in a multiline
// value, escaped keys, comments and nested arrays cannot be mistaken for edits.
// The full document has already passed syntax and key-definition validation.
function statementSpans(text) {
  const rows = [];
  let section = [];
  for (let cursor = skipVoid(text, 0); cursor < text.length; cursor = skipVoid(text, cursor)) {
    const start = text.lastIndexOf("\n", cursor - 1) + 1;
    let row;
    if (text[cursor] === "[") {
      const array = text[cursor + 1] === "[";
      const [key, end] = parseKey(text, cursor + (array ? 2 : 1), "]");
      section = key;
      row = { key, section, header: true, start };
      cursor = end + (array ? 1 : 0);
    } else {
      const [key, valueStart] = parseKey(text, cursor);
      const [, end] = extractValue(text, valueStart, undefined, 1000);
      let valueEnd = end;
      if (!['"', "'", "[", "{"].includes(text[valueStart])) {
        const comment = text.indexOf("#", valueStart);
        if (comment >= 0 && comment < valueEnd) valueEnd = comment;
        while (valueEnd > valueStart && " \t\r".includes(text[valueEnd - 1])) valueEnd--;
      }
      row = { key: [...section, ...key], section, start, valueStart, valueEnd };
      cursor = end;
    }
    const newline = text.indexOf("\n", cursor);
    cursor = newline < 0 ? text.length : newline + 1;
    rows.push({ ...row, end: cursor });
  }
  return rows;
}

function inlineMembers(source, start) {
  const members = [];
  let cursor = skipVoid(source, start + 1, true, true);
  while (source[cursor] !== "}") {
    const [key, valueStart] = parseKey(source, cursor);
    const structured = ['"', "'", "[", "{"].includes(source[valueStart]);
    const [, parsedEnd] = extractValue(source, valueStart, structured ? undefined : "}", 1000);
    const separator = structured ? skipVoid(source, parsedEnd, true, true) : parsedEnd;
    const comma = structured ? (source[separator] === "," ? separator : -1) :
      (source[separator - 1] === "," ? separator - 1 : -1);
    let valueEnd = structured ? parsedEnd : comma >= 0 ? comma : separator;
    while (valueEnd > valueStart && " \t".includes(source[valueEnd - 1])) valueEnd--;
    members.push({ key, start: cursor, end: comma >= 0 ? comma + 1 : valueEnd, valueStart, valueEnd });
    if (comma < 0) break;
    cursor = skipVoid(source, comma + 1, true, true);
  }
  return members;
}

function inlineServer(source, rows, target) {
  const row = rows.find((entry) => !entry.header && under(target, entry.key) && source[entry.valueStart] === "{");
  if (!row) return null;
  const members = inlineMembers(source, row.valueStart);
  const prefix = target.slice(row.key.length);
  const child = members.find((entry) => sameKey(entry.key, prefix) && source[entry.valueStart] === "{");
  return child ? { start: child.valueStart, prefix: [], members: inlineMembers(source, child.valueStart) } :
    { start: row.valueStart, prefix, members };
}

function serverTable(data, name) {
  if (!Object.hasOwn(data, "mcp_servers")) return undefined;
  if (!isTable(data.mcp_servers)) throw new Error('invalid Codex config: "mcp_servers" must be a table');
  return Object.hasOwn(data.mcp_servers, name) ? data.mcp_servers[name] : undefined;
}

function applyEdits(source, edits) {
  let out = source;
  for (const { start, end, value } of edits.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, start) + value + out.slice(end);
  }
  return out;
}

export function upsertTomlMcp(source, { name, command, args }) {
  const text = source.replace(/^\uFEFF/, "");
  const table = serverTable(validated(text, "invalid TOML in existing configuration"), name);
  if (table !== undefined && !isTable(table)) throw new Error(`invalid Codex config: ${name} must be a table`);
  if (table && Object.hasOwn(table, "url")) {
    throw new Error(`existing ${name} uses URL transport; remove that entry before configuring stdio`);
  }
  const target = ["mcp_servers", name];
  const rows = statementSpans(text);
  const inline = inlineServer(text, rows, target);
  const values = { command: tomlString(command), args: `[${args.map(tomlString).join(", ")}]` };
  const edits = [];
  const missing = [];
  for (const [field, value] of Object.entries(values)) {
    const key = [...(inline ? inline.prefix : target), field];
    const row = (inline ? inline.members : rows).find((entry) => !entry.header && sameKey(entry.key, key));
    if (row) edits.push({ start: row.valueStart, end: row.valueEnd, value });
    else missing.push([field, value]);
  }
  if (missing.length && inline) {
    const first = inline.members[0];
    const at = first?.start ?? inline.start + 1;
    const value = missing.map(([field, v]) => `${[...inline.prefix, field].map(tomlKey).join(".")} = ${v}`).join(", ");
    edits.push({ start: at, end: at, value: value + (first ? ", " : "") });
  } else if (missing.length) {
    const newline = text.includes("\r\n") ? "\r\n" : "\n";
    const anchor = rows.find((row) => row.header && row.key.length === target.length && under(row.key, target))
      || rows.find((row) => !row.header && row.section.length < target.length
        && row.key.length > target.length && under(row.key, target));
    const prefix = anchor ? target.slice(anchor.section.length) : [];
    const assignments = missing.map(([field, value]) => `${[...prefix, field].map(tomlKey).join(".")} = ${value}`);
    if (anchor) {
      const before = text[anchor.end - 1] === "\n" ? "" : newline;
      edits.push({ start: anchor.end, end: anchor.end, value: before + assignments.join(newline) + newline });
    } else {
      let before = text && !text.endsWith("\n") ? newline : "";
      if (text && !(text + before).endsWith(newline + newline)) before += newline;
      const header = `[${target.map(tomlKey).join(".")}]`;
      edits.push({ start: text.length, end: text.length, value: before + [header, ...assignments].join(newline) + newline });
    }
  }
  const next = applyEdits(text, edits);
  const updated = serverTable(validated(next, `cannot safely update ${name} in this TOML layout`), name);
  if (updated?.command !== command || !Array.isArray(updated.args) || updated.args.length !== args.length
      || updated.args.some((arg, index) => arg !== args[index])) {
    throw new Error(`cannot safely update ${name} in this TOML layout`);
  }
  return next;
}

export function removeTomlMcp(source, { name }) {
  const text = source.replace(/^\uFEFF/, "");
  if (serverTable(validated(text, "invalid TOML in existing configuration"), name) === undefined) {
    return { changed: false, text: source };
  }
  const target = ["mcp_servers", name];
  const rows = statementSpans(text);
  const edits = rows.filter((row) => under(row.key, target))
    .map(({ start, end }) => ({ start, end, value: "" }));
  const root = rows.find((row) => sameKey(row.key, ["mcp_servers"]) && text[row.valueStart] === "{");
  if (root) {
    let lastKept;
    for (const member of inlineMembers(text, root.valueStart)) {
      if (member.key[0] === name) edits.push({ start: member.start, end: member.end, value: "" });
      else lastKept = member;
    }
    if (lastKept && text[lastKept.end - 1] === ",") {
      edits.push({ start: lastKept.end - 1, end: lastKept.end, value: "" });
    }
  }
  const next = applyEdits(text, edits);
  if (serverTable(validated(next, `cannot safely remove ${name} from this TOML layout`), name) !== undefined) {
    throw new Error(`cannot safely remove ${name} from this TOML layout`);
  }
  return { changed: true, text: next.trim() ? next : "" };
}

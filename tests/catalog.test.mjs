/**
 * The catalog is the single source of engine metadata, shared by both
 * runtimes. These checks fail if the JSON and the code disagree — which is the
 * only way an engine can end up "keyless" in Python and "needs a key" in Node.
 */
import{  CATALOG, ENGINES, engineTier } from "/mnt/d/WSL/work/easy-websearch/scripts/engines/registry.mjs";

let pass = 0;
const fails = [];
function ok(name, cond, detail) {
  if (cond){  pass += 1; return; }
  fails.push(name + (detail ? " — " + detail : ""));
}

const rows = Object.entries(CATALOG);

ok("catalog: non-empty", rows.length >= 70, rows.length + " rows");
ok("catalog: every row is bound in the registry",
  rows.every(([name]) => ENGINES[name] !== undefined),
  rows.filter(([name]) => ENGINES[name] === undefined).map(([n]) => n).join(", "));
ok("catalog: no extra registry entry outside the catalog",
  Object.keys(ENGINES).every((name) => CATALOG[name] !== undefined),
  Object.keys(ENGINES).filter((n) => CATALOG[n] === undefined).join(", "));

const keys = rows.map(([name]) => name);
ok("catalog: keys sorted", keys.every((k, i) => i === 0 || keys[i - 1] < k));

// Field names are camelCase in JSON and flat in JS; a typo would silently
// disable a pool flag, so every value must be a known type.
const ALLOWED = new Set(["key", "extraKeys", "optionalKey", "keyedDefault", "auto", "backup", "setup"]);
const unknownFields = [];
for (const [name, meta] of rows) {
  for (const field of Object.keys(meta)) {
    if (!ALLOWED.has(field)) unknownFields.push(name + "." + field);
  }
}
ok("catalog: only known fields", unknownFields.length === 0, unknownFields.join(", "));

ok("catalog: setup is 'instance' or 'cli'",
  rows.every(([, m]) => m.setup === undefined || m.setup === "instance" || m.setup === "cli"),
  rows.filter(([, m]) => m.setup !== undefined && m.setup !== "instance" && m.setup !== "cli")
    .map(([n]) => n).join(", "));

// Pool flags only make sense on engines that have a credential: a keyless
// engine can never be "keyed default", and a backup with no key is just a
// slow engine in the default pool.
const badFlags = rows.filter(([, m]) => (m.keyedDefault || m.optionalKey) && !m.key).map(([n]) => n);
ok("catalog: keyed flags imply a key", badFlags.length === 0, badFlags.join(", "));

// Every key name must look like an environment variable, because that is what
// doctor prints and what the pool checks against process.env.
const badKeys = rows.filter(([, m]) => m.key && !/^[A-Z][A-Z0-9_]*$/.test(m.key)).map(([n, m]) => n + "=" + m.key);
ok("catalog: key names are env vars", badKeys.length === 0, badKeys.join(", "));

// The tiers are a partition: every engine lands in exactly one, and the
// counts are what --help shows.
const tiers = {};
for (const [name] of rows) {
  const tier = engineTier(name);
  tiers[tier] = (tiers[tier] || 0) + 1;
}
ok("tiers: every engine has one", Object.values(tiers).reduce((a, b) => a + b, 0) === rows.length);
ok("tiers: no unknown tier", Object.keys(tiers).every((t) =>
  ["always", "on intent", "need a key", "opt-in", "self-hosted", "local cli"].includes(t)), Object.keys(tiers).join(", "));

// A self-hosted engine must not be advertised as needing a key to obtain.
ok("tiers: self-hosted is not 'need a key'",
  rows.filter(([, m]) => m.setup === "instance").every(([n]) => engineTier(n) === "self-hosted"));

console.log(fails.length ? "FAIL" : "PASS", "— catalog (" + rows.length + " engines, " + pass + " checks)");
for (const f of fails) console.error("  FAIL: " + f);
process.exit(fails.length ? 1 : 0);

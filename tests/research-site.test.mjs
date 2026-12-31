import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const runFile = promisify(execFile);
const clients = [{ name: "Node", executable: process.execPath, flags: [], extension: "mjs" }];
if (process.argv[2]) {
  clients.push({ name: "Python", executable: process.argv[2], flags: ["-B"], extension: "py" });
}

const mirrorUrl = "https://mirror.example.org/releases/1";
const officialUrl = "https://docs.example.test/releases/1";
const releaseHits = [mirrorUrl, officialUrl].map((url) => ({
  title: "Product release notes",
  url,
  content: "The product release notes list the changes included in the latest version.",
}));
const canonicalHit = {
  url: "https://arxiv.org/abs/1706.03762",
  title: "Attention Is All You Need",
  content: "The article on the canonical host.",
};
const exportHit = {
  url: "https://export.arxiv.org/abs/1706.03762",
  title: "Attention Is All You Need (arXiv export host)",
  content: "The same article served from the export host with a longer snippet.",
};
const papers = "attention paper";
const releaseNotes = "product release notes";

const fixture = createServer((request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  const query = url.searchParams.get("q") || "";
  const results = query.startsWith(papers) ? [canonicalHit, exportHit] : releaseHits;
  response.writeHead(200, { "content-type": "application/json", connection: "close" });
  response.end(JSON.stringify({ results }));
});

async function runChecks(client, command, env) {
  const script = fileURLToPath(new URL(`../scripts/${command}.${client.extension}`, import.meta.url));
  const label = `${client.name} ${command}`;

  async function find(query, ...filters) {
    const commandFlags = command === "research"
      ? ["--queries", query, "--max-fetches", "0"]
      : ["--num", "10", "--no-cooldown"];
    const { stdout } = await runFile(client.executable, [
      ...client.flags, script, query, "--engine", "searxng", "--direct", "--json",
      ...commandFlags, ...filters,
    ], { env, encoding: "utf8", timeout: 15000 });
    const payload = JSON.parse(stdout);
    if (command === "research") {
      assert.equal(payload.evidence.length, 1, label);
      return payload.evidence[0].results;
    }
    return payload.results;
  }

  const urls = (hits) => hits.map((hit) => hit.url);
  assert.deepEqual(urls(await find(releaseNotes)), [mirrorUrl], label);
  assert.deepEqual(urls(await find(releaseNotes, "--site", "docs.example.test")), [officialUrl], label);
  assert.deepEqual(urls(await find(releaseNotes, "--exclude-site", "mirror.example.org")), [officialUrl], label);
  assert.deepEqual(urls(await find(papers)), [canonicalHit.url], label);

  const details = (hits) => hits.map(({ url, title, snippet, score }) => ({
    url, title, snippet, score: Number(score.toFixed(4)),
  }));
  const expected = ({ url, title, content }, rank) => [{
    url, title, snippet: content, score: Number((1 / (60 + rank)).toFixed(4)),
  }];
  assert.deepEqual(details(await find(papers, "--site", "export.arxiv.org")), expected(exportHit, 2), label);
  assert.deepEqual(details(await find(papers, "--exclude-site", "export.arxiv.org")), expected(canonicalHit, 1), label);
}

fixture.listen(0, "127.0.0.1");
await once(fixture, "listening");
try {
  const env = { ...process.env, SEARXNG_BASE_URL: `http://127.0.0.1:${fixture.address().port}` };
  const outcomes = await Promise.allSettled(clients.flatMap((client) =>
    ["search", "research"].map((command) => runChecks(client, command, env))));
  const failures = outcomes.filter((outcome) => outcome.status === "rejected").map((outcome) => outcome.reason);
  if (failures.length) throw new AggregateError(failures, "Site constraints failed");
  console.log(`Search and research site constraints passed for ${clients.map((client) => client.name).join(", ")}.`);
} finally {
  await new Promise((resolve) => fixture.close(resolve));
}

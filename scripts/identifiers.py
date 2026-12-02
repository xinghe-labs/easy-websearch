"""Whole-input identifier recognition for the scholarly engines.

Design rule: only a complete identifier counts. A DOI buried in a sentence is
not a lookup request — extracting it would answer a different question than the
one asked, and the first matching string in a paragraph is not reliably the one
the user meant.

Every helper returns None for "not an identifier" and never raises. A malformed
string in a search box is a non-match, not an error: an exception here would
turn a keyword search into a failed request for the whole engine.

Mirrors scripts/identifiers.mjs.
"""
import re
import urllib.parse

# arXiv ids: archive-number form (hep-th/9901001) and YYMM.NNNN, both with an
# optional version suffix.
ARXIV_ID = re.compile(r"^(?:[a-z-]+(?:\.[a-z]{2})?/\d{7}|\d{4}\.\d{4,5})(?:v[1-9]\d*)?$", re.I)

# DOI: 10.<registrant>/<suffix>, suffix non-empty and without whitespace.
DOI = re.compile(r"^10\.\d{4,9}/\S+$", re.I)

DOI_HOSTS = frozenset({"doi.org", "dx.doi.org", "www.doi.org"})
ARXIV_HOSTS = frozenset({"arxiv.org", "www.arxiv.org", "export.arxiv.org", "m.arxiv.org"})

_HTTP_RE = re.compile(r"^https?://", re.I)
_SPACE_RE = re.compile(r"\s")


def _resolver_path(text, hosts):
    """The identifier part of a resolver URL, or None.

    Returns None — not an exception — when the path is not valid
    percent-encoding: a typo in a search box must not fail the engine call.
    """
    if not _HTTP_RE.match(text) or _SPACE_RE.search(text):
        return None
    try:
        parts = urllib.parse.urlsplit(text)
    except ValueError:
        return None
    if (parts.hostname or "").lower() not in hosts:
        return None
    if parts.username or parts.password or parts.port:
        return None
    try:
        return urllib.parse.unquote(parts.path[1:], errors="strict")
    except UnicodeDecodeError:
        return None


def doi_identifier(value):
    """Is this string a DOI, possibly written as a doi.org URL or with a `doi:` prefix?"""
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return None
    path = _resolver_path(text, DOI_HOSTS)
    candidate = re.sub(r"^doi:\s*", "", text, flags=re.I) if path is None else path
    return candidate.lower() if DOI.match(candidate) else None


def arxiv_identifier(value):
    """Is this string an arXiv id, possibly an arxiv.org URL or an arXiv DOI?"""
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return None

    path = _resolver_path(text, ARXIV_HOSTS)
    if path is None:
        candidate = re.sub(r"^arxiv:\s*", "", text, flags=re.I)
    else:
        candidate = re.sub(r"\.pdf$", "", re.sub(r"^(?:abs|pdf|html|format)/", "", path, flags=re.I), flags=re.I)

    # arXiv registers DOIs as 10.48550/arXiv.<id>; accept that spelling too.
    if path is None:
        doi = doi_identifier(text)
        if doi is not None and doi.startswith("10.48550/arxiv."):
            candidate = doi[len("10.48550/arxiv."):]

    return candidate.lower() if ARXIV_ID.match(candidate) else None


def without_arxiv_version(identifier):
    """Strip a version suffix so `2401.12345v3` and `2401.12345` compare equal."""
    return re.sub(r"v[0-9]+$", "", str(identifier or ""), flags=re.I)


def identify_query(query):
    """Classify a whole query as an identifier lookup.

    Returns {"kind": "doi"|"arxiv", "value": str, "canonical_url": str} or None.
    arXiv is checked first: its ids are never valid DOIs (they lack the 10.
    prefix), so this cannot steal a real DOI — while it does catch arXiv's own
    10.48550/arXiv.<id> spelling, which Crossref barely indexes.
    """
    arxiv = arxiv_identifier(query)
    if arxiv:
        bare = without_arxiv_version(arxiv)
        return {"kind": "arxiv", "value": bare, "canonical_url": f"https://arxiv.org/abs/{bare}"}
    doi = doi_identifier(query)
    if doi:
        return {"kind": "doi", "value": doi, "canonical_url": f"https://doi.org/{doi}"}
    return None

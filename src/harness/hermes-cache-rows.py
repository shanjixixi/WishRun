"""#131 Judge ordinary provider_models_cache.json rows the way the installed Hermes serves them from disk.

stdin: {"now": seconds, "rows": {key: row}} taken from the snapshot WishRun fingerprinted.
stdout: [[key, [model ids]], ...] for every row cached_provider_model_ids would serve without a network
call right now; any other row is left out. Nothing is fetched or written and no credential leaves.
"""
import json
import sys

from hermes_cli import models


def served(key, row, now):
    slug = models._normalized_cache_slug(key)
    # Hermes reads a provider's row under its normalized slug only.
    if slug != key:
        return None
    # The identity Hermes would key this provider's row with now, and its own age windows: 1 h fresh,
    # 7 d stale serve, 60 s for a curated fallback row, 300 s (and empty allowed) for the native catalog.
    tier = models._disk_serve_tier(row, models._credential_fingerprint(slug), now, is_ollama=slug == "ollama")
    if tier is None:
        return None
    # Only a fresh, verified row may advertise account-gated models.
    verified = tier == "fresh" and not row.get("fallback")
    ids = [m for m in row["models"] if isinstance(m, str)
           and (verified or not models._model_requires_account_discovery(slug, m))]
    return [m for m in models._chat_catalog_rows(ids) if isinstance(m, str)]


def main():
    payload = json.loads(sys.stdin.buffer.read())
    now = float(payload["now"])
    out = []
    for key, row in payload["rows"].items():
        try:
            ids = served(key, row, now)
        except Exception:
            # An identity Hermes cannot compute serves nothing, like a cache miss.
            ids = None
        if ids is not None:
            out.append([key, ids])
    print(json.dumps(out))


if __name__ == "__main__":
    main()

"""Read only the selected model through the installed Hermes parser."""
import json
import sys

from hermes_cli.config_model_section import _normalize_root_model_keys
from hermes_yaml import YAML, YAMLError, safe_load


def supported(text, pure=False):
    # Inspect tokens, not lines: quoted keys, comments and block scalar contents
    # must never be mistaken for directives, explicit keys or merge operators.
    parser = YAML(typ="safe", pure=pure)
    parser.version = (1, 1)
    try:
        for token in parser.scan(text):
            if token.id in ("<anchor>", "<alias>", "<tag>", "<document start>", "<document end>"):
                return False
            if token.id == "?" and token.start_mark.index != token.end_mark.index:
                return False
            if token.id == "<scalar>" and token.plain and token.value == "<<":
                return False
    except YAMLError:
        # Like hermes_yaml.safe_load, retry a libyaml rejection in pure mode.
        return not pure and supported(text, True)
    return True


def extract(text):
    if not supported(text):
        return None
    root = safe_load(text)
    if not isinstance(root, dict):
        return None
    section = root.get("model")
    fields = section if isinstance(section, dict) else {"default": section}
    # Normalization can flatten a mapping or coerce a provider list to text.
    # Reject before that happens, including empty collections masking aliases.
    values = [fields.get(k) for k in ("default", "model", "name", "provider")]
    if any(isinstance(v, (list, dict)) for v in [*values, root.get("provider")]):
        return None
    normalized = _normalize_root_model_keys(root).get("model")
    if isinstance(normalized, str):
        normalized = {"default": normalized}
    if not isinstance(normalized, dict):
        return None
    model = normalized.get("default")
    provider = normalized.get("provider") or "auto"
    if isinstance(model, str) and model.strip() and isinstance(provider, str):
        return [provider.strip() or "auto", model.strip()]
    return None


if __name__ == "__main__":
    print(json.dumps(extract(sys.stdin.buffer.read().decode("utf-8-sig"))))

#!/usr/bin/env python3
"""CI lint: fail on duplicate mapping keys within the same YAML path.

PR 201 review found sibling duplicate `properties:` keys under
spring.kafka.producer in identity/journey/transaction application.yml --
a config error that unit-only suites never caught. This scanner walks every
application.yml with a minimal indent-based parser (stdlib only) and exits
non-zero listing any duplicate key path. Quoted keys ("[a.b]") are compared
by their unquoted form, matching how Spring resolves them.
"""
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
KEY_RE = re.compile(r'^\s*(?:"([^"]+)"|([^:"#]+?))\s*:(?:\s|$)')


def scan(path):
    """Yield (path_tuple, key) for every mapping entry; report duplicates."""
    problems = []
    stack = []  # list of (indent, set_of_keys)
    with open(path, encoding="utf-8") as fh:
        for lineno, line in enumerate(fh, 1):
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            indent = len(line) - len(line.lstrip(" "))
            if line.lstrip().startswith("- "):
                continue  # list items don't open mappings here
            m = KEY_RE.match(line.rstrip("\n"))
            if not m:
                continue
            key = m.group(1) if m.group(1) is not None else m.group(2).strip()
            while stack and stack[-1][0] > indent:
                stack.pop()
            if stack and stack[-1][0] == indent:
                seen = stack[-1][1]
                if key in seen:
                    problems.append(f"{path}:{lineno}: duplicate key '{key}'")
                else:
                    seen.add(key)
            else:
                stack.append((indent, {key}))
    return problems


def main():
    targets = []
    for dirpath, dirnames, filenames in os.walk(os.path.join(ROOT, "services")):
        dirnames[:] = [d for d in dirnames if d not in ("node_modules", "target", ".git")]
        for fn in filenames:
            if fn == "application.yml" or fn == "application.yaml":
                targets.append(os.path.join(dirpath, fn))
    all_problems = []
    for t in sorted(targets):
        all_problems.extend(scan(t))
    if all_problems:
        print("YAML duplicate-key lint FAILED:", file=sys.stderr)
        for p in all_problems:
            print("  " + p, file=sys.stderr)
        sys.exit(1)
    print(f"yaml duplicate-key lint OK ({len(targets)} application.yml files)")


if __name__ == "__main__":
    main()
"""Locate Python comments in gate inputs without importing project code."""

import ast
import io
import json
import sys
import tokenize


def comments(source):
    try:
        # Tokenization alone can succeed for malformed statements. Keep their raw evidence.
        ast.parse(source)
        tokens = tokenize.generate_tokens(io.StringIO(source, newline=None).readline)
        return [(t.start[0] - 1, len(t.line[:t.start[1]].encode("utf-16-le")) // 2)
                for t in tokens if t.type == tokenize.COMMENT]
    except (SyntaxError, ValueError, tokenize.TokenError, RecursionError):
        return []


if __name__ == "__main__":
    json.dump([comments(source) for source in json.load(sys.stdin)], sys.stdout)

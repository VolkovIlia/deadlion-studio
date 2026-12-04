"""Locate Python comments and docstrings without importing project code."""

import ast
import io
import json
import sys
import tokenize


SCOPES = (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)


def utf16_length(text):
    return len(text) if text.isascii() else len(text.encode("utf-16-le")) // 2


def ast_column(line, byte_offset):
    # AST columns count UTF-8 bytes; the gate slices JavaScript UTF-16 strings.
    if line.isascii():
        return byte_offset
    return utf16_length(line.encode()[:byte_offset].decode())


def docstrings(tree, source):
    lines = None
    for scope in ast.walk(tree):
        if not isinstance(scope, SCOPES) or ast.get_docstring(scope, clean=False) is None:
            continue
        if lines is None:
            lines = source.split("\n")
        expr = scope.body[0]
        first, last = expr.lineno - 1, expr.end_lineno - 1
        yield (first, ast_column(lines[first], expr.col_offset),
               last, ast_column(lines[last], expr.end_col_offset))


def ignored_spans(source):
    try:
        # Tokenization alone can succeed for malformed statements. Keep their raw evidence.
        tree = ast.parse(source)
        if "\r" in source:
            source = source.replace("\r\n", "\n").replace("\r", "\n")
        spans = list(docstrings(tree, source))
        if "#" in source:
            for token in tokenize.generate_tokens(io.StringIO(source).readline):
                if token.type == tokenize.COMMENT:
                    row, col = token.start
                    begin = utf16_length(token.line[:col])
                    spans.append((row - 1, begin, row - 1, begin + utf16_length(token.string)))
        if not spans:
            return []
        # Parsing alone accepts invalid scopes such as a module-level return.
        # Validate the tree before suppressing evidence; never execute the code object.
        compile(tree, "<gate input>", "exec", dont_inherit=True)
        # Editing from the end leaves earlier columns valid, including a trailing comment.
        spans.sort(reverse=True)
        return spans
    except (SyntaxError, ValueError, tokenize.TokenError, RecursionError):
        return []


if __name__ == "__main__":
    json.dump([ignored_spans(source) for source in json.load(sys.stdin)], sys.stdout)

"""One request on standard input, one response on standard output (protocol hdp-extension/1)."""
import ast
import json
import sys

PROTOCOL = "hdp-extension/1"


def outline(file, source):
    if not file.endswith(".py"):
        return []
    try:
        tree = ast.parse(source)
    except (SyntaxError, ValueError):
        # A file that does not parse declares nothing we can vouch for.
        return []
    lines = source.split("\n")
    symbols = []

    def signature(node):
        text = lines[node.lineno - 1].strip() if node.lineno <= len(lines) else ""
        return text[:2000]

    def visit(body, container):
        for node in body:
            if isinstance(node, ast.ClassDef):
                name = f"{container}.{node.name}" if container else node.name
                symbols.append(entry(node, name, "class"))
                visit(node.body, name)
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                name = f"{container}.{node.name}" if container else node.name
                symbols.append(entry(node, name, "method" if container else "function"))

    def entry(node, name, kind):
        end = min(getattr(node, "end_lineno", node.lineno) or node.lineno, len(lines))
        return {
            "name": name[:300],
            "kind": kind,
            "line": node.lineno,
            "endLine": max(end, node.lineno),
            "signature": signature(node),
            "exported": not node.name.startswith("_"),
        }

    visit(tree.body, None)
    return symbols


def main():
    request = json.load(sys.stdin)
    response = {"protocol": PROTOCOL, "id": request["id"]}
    if request["method"] == "describe":
        response["result"] = {
            "id": "examples/python-ast",
            "version": "1.0.0",
            "provides": [{"point": "repository.analyzer", "id": "python-ast"}],
        }
    elif request["method"] == "repository.analyzer/analyze":
        response["result"] = {
            "files": [
                {"file": item["file"], "symbols": outline(item["file"], item["source"])}
                for item in request["params"]["files"]
            ]
        }
    else:
        response["error"] = {"message": "unknown method " + request["method"]}
    json.dump(response, sys.stdout)


main()

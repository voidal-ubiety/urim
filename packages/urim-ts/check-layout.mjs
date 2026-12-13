import { readFileSync } from "node:fs";
import ts from "typescript";

for (const file of process.argv.slice(2)) {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const line = offset => source.getLineAndCharacterOfPosition(offset).line;

  function visit(node) {
    let fields;
    if (ts.isObjectLiteralExpression(node)) fields = node.properties;
    if (ts.isTypeLiteralNode(node)) fields = node.members;

    if (fields && fields.length >= 3) {
      const sharedLine = fields.slice(1).some((field, index) =>
        line(fields[index].end) === line(field.getStart(source))
      );
      if (sharedLine) {
        console.error(`${file}:${line(node.getStart(source)) + 1}: put each field on its own line`);
        process.exitCode = 1;
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(source);
}

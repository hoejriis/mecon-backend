#!/usr/bin/env node
// The generated mutants of a TypeScript component, for scripts/mutation_run.py: node scripts/mutants_ts.mjs <src>
// Prints a JSON array of {scope, op, file, start, end, new, first, last}; positions are UTF-8 bytes. It uses the
// TypeScript parser this directory installs, and breaks the same things as the Python generator in mutation_run.py.
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';

const src = resolve(process.argv[2]);
const K = ts.SyntaxKind;
const SWAP = new Map([
  [K.LessThanToken, ['compare', '<=']], [K.LessThanEqualsToken, ['compare', '<']],
  [K.GreaterThanToken, ['compare', '>=']], [K.GreaterThanEqualsToken, ['compare', '>']],
  [K.EqualsEqualsEqualsToken, ['compare', '!==']], [K.ExclamationEqualsEqualsToken, ['compare', '===']],
  [K.AmpersandAmpersandToken, ['logic', '||']], [K.BarBarToken, ['logic', '&&']],
  [K.PlusEqualsToken, ['add', '-=']],
]);
const QUIET = /(^|\.)(console|log|logger|diag)(\.|$)/i; // a call only a reader of the log would miss
const SKIP = /(\.test|\.gen|\.d)\.tsx?$|(^|\/)test\//;

const out = [];
for (const name of readdirSync(src, { recursive: true }).map(String).sort()) {
  if (!/\.tsx?$/.test(name) || SKIP.test(name)) continue;
  const text = readFileSync(join(src, name), 'utf8');
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const byte = (pos) => Buffer.byteLength(text.slice(0, pos));
  const line = (pos) => file.getLineAndCharacterOfPosition(pos).line + 1;
  const add = (scope, op, node, from, to, replacement) => out.push({
    scope, op, file: name, start: byte(from), end: byte(to), new: replacement,
    first: line(node.getStart(file)), last: line(node.end),
  });
  const visit = (node, scope) => {
    if (ts.isTypeNode(node)) return;
    let inner = scope;
    const named = (ts.isFunctionLike(node) || ts.isClassLike(node)) && node.name ? node.name
      : ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isFunctionLike(node.initializer) ? node.name : null;
    if (named) inner = [...scope, named.getText(file).replace(/[^\w$]/g, '')];
    const at = inner.join('.');
    if (ts.isBinaryExpression(node) && SWAP.has(node.operatorToken.kind)) {
      const [op, replacement] = SWAP.get(node.operatorToken.kind);
      add(at, op, node, node.operatorToken.getStart(file), node.operatorToken.end, replacement);
    } else if (ts.isPrefixUnaryExpression(node) && node.operator === K.ExclamationToken) {
      add(at, 'not', node, node.getStart(file), node.getStart(file) + 1, '');
    } else if (ts.isReturnStatement(node) && node.expression && (node.expression.kind === K.TrueKeyword || node.expression.kind === K.FalseKeyword)) {
      add(at, 'return', node, node.expression.getStart(file), node.expression.end, node.expression.kind === K.TrueKeyword ? 'false' : 'true');
    } else if (ts.isExpressionStatement(node)) {
      let call = node.expression;
      if (ts.isVoidExpression(call) || ts.isAwaitExpression(call)) call = call.expression;
      if (ts.isCallExpression(call)) {
        if (QUIET.test(call.expression.getText(file)) || call.expression.kind === K.SuperKeyword) return;
        add(at, 'call', node, node.getStart(file), node.end, ';');
      }
    }
    ts.forEachChild(node, (child) => visit(child, inner));
  };
  visit(file, []);
}
process.stdout.write(JSON.stringify(out));

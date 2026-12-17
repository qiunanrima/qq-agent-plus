import { parse, VisitorKeys, latestEcmaVersion } from 'espree';
import { analyze } from 'eslint-scope';
import globals from 'globals';

// These are language/Node globals, not project-specific names. In particular,
// CommonJS-only require/module are not globals in the repository's ES modules.
const nodeGlobals = new Set([...Object.keys(globals.builtin), ...Object.keys(globals.nodeBuiltin)]);

export class ScanSyntaxError extends SyntaxError {}

export function findUndefinedCalls(source, { ignore = new Set() } = {}) {
  let ast;
  try {
    ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module', loc: true, range: true });
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new ScanSyntaxError(error.message, { cause: error });
  }
  const scopes = analyze(ast, { ecmaVersion: latestEcmaVersion, sourceType: 'module', ignoreEval: true });
  // Reference identity matters: a binding in a sibling function or block must
  // not hide an unresolved call with the same name elsewhere in the file.
  const unresolved = new Set(scopes.globalScope.through.map(reference => reference.identifier));
  const missing = new Map();
  function visit(node) {
    if ((node.type === 'CallExpression' || node.type === 'NewExpression')
      && node.callee.type === 'Identifier' && unresolved.has(node.callee)) {
      const { name, loc } = node.callee;
      if (!nodeGlobals.has(name) && !ignore.has(name) && !missing.has(name)) missing.set(name, loc.start.line);
    }
    // Walk syntax nodes only, including template interpolations, optional calls
    // and parameter defaults; comments, literal text and property names aren't calls.
    for (const key of VisitorKeys[node.type] || []) {
      const child = node[key];
      if (Array.isArray(child)) { for (const item of child) if (item) visit(item); }
      else if (child) visit(child);
    }
  }
  visit(ast);
  return missing;
}

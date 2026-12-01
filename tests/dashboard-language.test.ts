import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { message, portuguese } from '../frontend/dashboard-language.ts';

test('dashboard message keys all have a Portuguese translation and translated components keep Portuguese copy in the catalog', () => {
  const directory = new URL('../frontend/', import.meta.url);
  const bilingualComponents = new Set(['dashboard-overview.jsx', 'dashboard-revenue.jsx', 'dashboard-search.jsx']);
  const translatedCopy = new Set(Object.values(portuguese));
  for (const file of readdirSync(directory)) {
    if (!/^(?:Dashboard|dashboard-[\w-]+)\.(?:jsx|ts)$/.test(file)
        || file === 'dashboard-language.ts' || bilingualComponents.has(file)) continue;
    const source = ts.createSourceFile(file, readFileSync(new URL(file, directory), 'utf8'), ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && node.expression.getText(source) === 'message') {
        const key = node.arguments[0];
        assert(key && ts.isStringLiteral(key), file);
        assert(Object.hasOwn(portuguese, key.text), `${file}: ${key.text}`);
      } else if (ts.isStringLiteral(node) || ts.isJsxText(node) || ts.isTemplateLiteralToken(node)) {
        if (!(ts.isCallExpression(node.parent) && node.parent.expression.getText(source) === 'message')) {
          const copy = node.text.trim().replace(/\s+/g, ' ');
          assert(copy === 'Português' || (!/[ãõçáéíóúâêôà]/i.test(copy) && (!translatedCopy.has(copy) || Object.hasOwn(portuguese, copy))),
            `${file}: hardcoded Portuguese copy: ${copy}`);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  assert.equal(message('Enter a valid email address.', 'pt-BR'), 'Digite um e-mail válido.');
  assert.equal(message('Enter a valid email address.', 'en'), 'Enter a valid email address.');
});

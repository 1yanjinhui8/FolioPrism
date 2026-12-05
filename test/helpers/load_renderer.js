'use strict';

/**
 * 零第三方依赖的原生 ES Module 内存测试加载器（面向 Node vm 沙箱）。
 *
 * 浏览器与 Electron 生产环境直接通过 `<script type="module" src="/assets/app.js">`
 * 加载原生 ES Modules；单元测试使用 Node `vm` mock DOM 沙箱，为了兼容 Node 22/26 CI
 * 且不引入 `--experimental-vm-modules`，本模块在内存中按静态 `import` 图拓扑解析
 * `src/renderer/**\/*.js`，检测循环依赖后在同一 `vm.Context` 中执行。
 */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const RENDERER_DIR = path.join(ROOT_DIR, 'src', 'renderer');
const DEFAULT_ENTRY = path.join(RENDERER_DIR, 'app.js');

function preserveNewlines(text, replacement) {
  const newlines = (text.match(/\n/g) || []).length;
  if (!newlines) return replacement;
  return replacement + '\n'.repeat(newlines);
}

function resolveRelativeModule(fromFile, specifier) {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
    throw new Error(`Unsupported non-relative static import "${specifier}" in ${fromFile}`);
  }
  const abs = path.resolve(path.dirname(fromFile), specifier);
  const relToRenderer = path.relative(RENDERER_DIR, abs);
  if (relToRenderer.startsWith('..') || path.isAbsolute(relToRenderer)) {
    throw new Error(`Import "${specifier}" escapes src/renderer from ${fromFile}`);
  }
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    throw new Error(`Imported module not found: "${specifier}" (resolved ${abs}) from ${fromFile}`);
  }
  return abs;
}

function parseNamedBindings(specList) {
  return specList
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((item) => {
      const m = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(item);
      if (m) return { imported: m[1], local: m[2] };
      return { imported: item, local: item };
    });
}

/**
 * 将单个 ES Module 源码转换为可在 vm 工厂函数中执行的脚本文本，同时收集其静态依赖。
 * 约定：只解析顶层（行首无缩进）静态 import/export 语句，动态 import(...) 保持原样。
 */
function transformModuleSource(absPath, rawCode) {
  const code = String(rawCode || '').replace(/\r\n/g, '\n');
  const deps = [];
  const exportedBindings = []; // { exportName, localName }
  let modIdx = 0;

  // 1) Re-exports: export { a, b as c } from './x.js';
  let out = code.replace(
    /^export\s*\{([\s\S]*?)\}\s*from\s*['"]([^'"]+)['"]\s*;?/gm,
    (full, list, spec) => {
      const target = resolveRelativeModule(absPath, spec);
      deps.push(target);
      const id = '__reexp_' + modIdx++;
      const pairs = parseNamedBindings(list);
      const decls = [`const ${id} = __require(${JSON.stringify(target)});`];
      for (const p of pairs) {
        decls.push(
          `Object.defineProperty(__exports, ${JSON.stringify(p.local)}, { enumerable: true, get: () => ${id}[${JSON.stringify(p.imported)}] });`
        );
      }
      return preserveNewlines(full, decls.join(' '));
    }
  );

  // 2) Static imports (multi-line supported, anchored at column 0)
  out = out.replace(
    /^import\s+(?:(\*\s+as\s+[A-Za-z_$][\w$]*)|([A-Za-z_$][\w$]*)\s*,\s*\{([\s\S]*?)\}|\{([\s\S]*?)\}|([A-Za-z_$][\w$]*))\s+from\s*['"]([^'"]+)['"]\s*;?/gm,
    (full, starPart, defWithNamed, namedWithDef, namedOnly, defOnly, spec) => {
      const target = resolveRelativeModule(absPath, spec);
      deps.push(target);
      const id = '__mod_' + modIdx++;
      const stmts = [`const ${id} = __require(${JSON.stringify(target)});`];
      if (starPart) {
        const ns = starPart.replace(/^\*\s+as\s+/, '').trim();
        stmts.push(`const ${ns} = ${id};`);
      } else if (defWithNamed) {
        stmts.push(`const ${defWithNamed} = ${id}.default;`);
        const pairs = parseNamedBindings(namedWithDef);
        const destruct = pairs.map((p) => (p.imported === p.local ? p.local : `${p.imported}: ${p.local}`)).join(', ');
        if (destruct) stmts.push(`const { ${destruct} } = ${id};`);
      } else if (namedOnly != null) {
        const pairs = parseNamedBindings(namedOnly);
        const destruct = pairs.map((p) => (p.imported === p.local ? p.local : `${p.imported}: ${p.local}`)).join(', ');
        if (destruct) stmts.push(`const { ${destruct} } = ${id};`);
      } else if (defOnly) {
        stmts.push(`const ${defOnly} = ${id}.default;`);
      }
      return preserveNewlines(full, stmts.join(' '));
    }
  );

  // Side-effect import: import './side.js';
  out = out.replace(/^import\s*['"]([^'"]+)['"]\s*;?/gm, (full, spec) => {
    const target = resolveRelativeModule(absPath, spec);
    deps.push(target);
    return preserveNewlines(full, `__require(${JSON.stringify(target)});`);
  });

  // 3) Export declarations
  // export { a, b as c };
  out = out.replace(/^export\s*\{([\s\S]*?)\}\s*;?/gm, (full, list) => {
    const pairs = parseNamedBindings(list);
    for (const p of pairs) {
      exportedBindings.push({ exportName: p.local, localName: p.imported });
    }
    return preserveNewlines(full, '');
  });

  // export async function foo(...) / export function foo(...) / export class Foo
  out = out.replace(
    /^export\s+(async\s+function\*?\s+|function\*?\s+|class\s+)([A-Za-z_$][\w$]*)/gm,
    (_, kw, name) => {
      exportedBindings.push({ exportName: name, localName: name });
      return `${kw}${name}`;
    }
  );

  // export const|let|var foo = ...
  out = out.replace(/^export\s+(const|let|var)\s+([A-Za-z_$][\w$]*)/gm, (_, kw, name) => {
    exportedBindings.push({ exportName: name, localName: name });
    return `${kw} ${name}`;
  });

  // export default ...
  out = out.replace(/^export\s+default\s+/gm, () => {
    exportedBindings.push({ exportName: 'default', localName: '__default_export__' });
    return 'const __default_export__ = ';
  });

  if (exportedBindings.length) {
    const props = exportedBindings
      .map(
        (b) =>
          `${JSON.stringify(b.exportName)}: { enumerable: true, get: function () { return ${b.localName}; } }`
      )
      .join(', ');
    out += `\nObject.defineProperties(__exports, { ${props} });\n`;
  }

  return { deps, transformed: out };
}

/**
 * 递归分析入口文件的完整模块图，检测循环依赖并返回拓扑加载顺序。
 */
function analyzeRendererGraph(entryAbs) {
  const entry = path.resolve(entryAbs || DEFAULT_ENTRY);
  const visited = new Set();
  const inStack = new Set();
  const stackPath = [];
  const cycles = [];
  const edges = new Map();
  const parsed = new Map();
  const order = [];

  function dfs(absFile) {
    if (inStack.has(absFile)) {
      const idx = stackPath.indexOf(absFile);
      cycles.push(stackPath.slice(idx).concat(absFile).map((p) => path.relative(ROOT_DIR, p).replace(/\\/g, '/')));
      return;
    }
    if (visited.has(absFile)) return;
    visited.add(absFile);
    inStack.add(absFile);
    stackPath.push(absFile);

    const raw = fs.readFileSync(absFile, 'utf8');
    const info = transformModuleSource(absFile, raw);
    parsed.set(absFile, { raw, transformed: info.transformed, deps: info.deps });
    edges.set(
      path.relative(ROOT_DIR, absFile).replace(/\\/g, '/'),
      info.deps.map((d) => path.relative(ROOT_DIR, d).replace(/\\/g, '/'))
    );

    for (const dep of info.deps) {
      dfs(dep);
    }

    stackPath.pop();
    inStack.delete(absFile);
    order.push(absFile);
  }

  dfs(entry);
  return {
    entry,
    files: order.map((p) => path.relative(ROOT_DIR, p).replace(/\\/g, '/')),
    order,
    edges,
    parsed,
    cycles,
  };
}

/**
 * 将 `src/renderer/app.js` 及其完整 ESM 依赖图加载到指定的 vm sandbox 或 vm.Context 中。
 */
function loadRendererIntoSandbox(sandboxOrCtx, opts) {
  const o = opts || {};
  const entry = o.entry ? path.resolve(o.entry) : DEFAULT_ENTRY;
  const graph = analyzeRendererGraph(entry);
  if (graph.cycles.length) {
    throw new Error('Circular ES module dependency detected: ' + graph.cycles.map((c) => c.join(' -> ')).join('; '));
  }

  const ctx = vm.isContext(sandboxOrCtx) ? sandboxOrCtx : vm.createContext(sandboxOrCtx);
  const moduleCache = new Map();

  function requireModule(absFile) {
    if (moduleCache.has(absFile)) return moduleCache.get(absFile);
    const rec = graph.parsed.get(absFile);
    if (!rec) throw new Error('Module not found in pre-analyzed graph: ' + absFile);
    const exportsObj = {};
    moduleCache.set(absFile, exportsObj);

    const relName = path.relative(ROOT_DIR, absFile).replace(/\\/g, '/');
    const wrapped = '(function(__require, __exports) { "use strict"; ' + rec.transformed + '\n})';
    const vmOpts = { filename: relName };
    if (typeof o.importModuleDynamically === 'function') {
      vmOpts.importModuleDynamically = o.importModuleDynamically;
    }
    const factory = vm.runInContext(wrapped, ctx, vmOpts);
    factory(requireModule, exportsObj);
    return exportsObj;
  }

  for (const absFile of graph.order) {
    requireModule(absFile);
  }

  return { ctx, graph, exports: moduleCache.get(graph.entry) };
}

module.exports = {
  ROOT_DIR,
  RENDERER_DIR,
  DEFAULT_ENTRY,
  analyzeRendererGraph,
  loadRendererIntoSandbox,
};

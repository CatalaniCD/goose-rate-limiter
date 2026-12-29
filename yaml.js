'use strict';
/**
 * yaml.js — minimal YAML reader for config.yaml (zero dependencies).
 *
 * Supports the subset the limiter's config uses: nested mappings,
 * scalars (number / boolean / null / string), quoted strings, inline
 * `{...}` / `[...]` (JSON-ish) and `#` comments. That is all that is
 * needed to keep `config.yaml` readable without npm.
 */

/**
 * Turn a raw scalar token into a JS value.
 * @param {string} raw the text after "key:"
 * @return {*} parsed value
 */
function scalar(raw) {
  const s = raw.trim();
  if (s === '') return '';
  if (s.startsWith('"') && s.endsWith('"') && s.length > 1) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length > 1) {
    return s.slice(1, -1);
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if (/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(s)) return Number(s);
  if (s[0] === '{' || s[0] === '[') {
    try { return JSON.parse(s); } catch { /* fall through */ }
  }
  return s;
}

/**
 * Drop a trailing `# comment`, ignoring `#` inside quotes.
 * @param {string} line one line of YAML
 * @return {string} the line without its comment
 */
function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Parse a YAML document into a plain object.
 * @param {string} text the YAML text
 * @return {object} the parsed mapping
 */
function parseYaml(text) {
  const root = {};
  const stack = [{ indent: -1, node: root }];
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');

  for (let n = 0; n < lines.length; n++) {
    const line = stripComment(lines[n]).replace(/\s+$/, '');
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    const body = line.trim();
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) {
      stack.pop();
    }
    const parent = stack[stack.length - 1].node;
    const colon = body.indexOf(':');
    if (colon < 0) {
      throw new Error(`yaml: line ${n + 1} is not "key: value"`);
    }
    const key = body.slice(0, colon).trim()
      .replace(/^["']|["']$/g, '');
    const rest = body.slice(colon + 1).trim();
    if (rest === '') {
      const child = {};
      parent[key] = child;
      stack.push({ indent, node: child });
    } else {
      parent[key] = scalar(rest);
    }
  }
  return root;
}

module.exports = { parseYaml };

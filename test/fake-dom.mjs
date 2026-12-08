// Minimal DOM for running page probes in Node: only what the probes use
class Text {
  constructor(value) { this.nodeType = 3; this.nodeValue = value; this.parentElement = null; }
}

class Element {
  constructor(tag, attrs = {}, children = []) {
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.attrs = { ...attrs };
    this.parentElement = null;
    this.childNodes = [];
    for (const c of children) this.append(c);
  }
  append(c) {
    const node = typeof c === 'string' ? new Text(c) : c;
    node.parentElement = this;
    this.childNodes.push(node);
  }
  remove() {
    const p = this.parentElement;
    if (p) p.childNodes = p.childNodes.filter(n => n !== this);
    this.parentElement = null;
  }
  get children() { return this.childNodes.filter(n => n.nodeType === 1); }
  get innerText() { return this.childNodes.map(n => (n.nodeType === 3 ? n.nodeValue : n.innerText)).join(' '); }
  get textContent() { return this.innerText; }
  get disabled() { return 'disabled' in this.attrs; }
  getAttribute(name) { return name in this.attrs ? String(this.attrs[name]) : null; }
  hasAttribute(name) { return name in this.attrs; }
  getBoundingClientRect() {
    const [left, top, width, height] = this.attrs.hidden !== undefined ? [0, 0, 0, 0] : (this.attrs.rect || [0, 0, 1, 1]);
    return { left, top, width, height };
  }
  contains(other) {
    for (let n = other; n; n = n.parentElement) if (n === this) return true;
    return false;
  }
  descendants() { return this.children.flatMap(c => [c, ...c.descendants()]); }
  querySelectorAll(sel) { return this.descendants().filter(el => matches(el, sel)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  closest(sel) {
    for (let n = this; n; n = n.parentElement) if (matches(n, sel)) return n;
    return null;
  }
}

function attrTest(el, expr) {
  const eq = expr.indexOf('=');
  if (eq < 0) return el.hasAttribute(expr);
  return el.getAttribute(expr.slice(0, eq)) === expr.slice(eq + 1).replace(/^"|"$/g, '');
}

// supports: tag, [attr], [attr="v"], :not([attr="v"]) and comma lists
function matchesOne(el, sel) {
  const m = sel.trim().match(/^([a-z0-9]*)(.*)$/i);
  if (m[1] && el.tagName !== m[1].toUpperCase()) return false;
  for (const [, not, a, b] of m[2].matchAll(/(:not\()?\[([^\]]+)\]|(\))/g)) {
    if (b) continue;
    if (Boolean(not) === attrTest(el, a)) return false;
  }
  return true;
}

function matches(el, sel) {
  return sel.split(',').some(s => matchesOne(el, s));
}

export const h = (tag, attrs, ...children) => new Element(tag, attrs, children);

export function fakePage(body) {
  const html = h('html', {}, body);
  const document = {
    body,
    documentElement: html,
    querySelectorAll: sel => [html, ...html.descendants()].filter(el => matches(el, sel)),
    querySelector: sel => document.querySelectorAll(sel)[0] || null,
    createTreeWalker(root) {
      const texts = [];
      const walk = n => n.childNodes.forEach(c => (c.nodeType === 3 ? texts.push(c) : walk(c)));
      walk(root);
      let i = 0;
      return { nextNode: () => texts[i++] || null };
    },
  };
  const window = {};
  return {
    document,
    evaluate: expr => new Function('document', 'window', 'NodeFilter', `return ${expr}`)(document, window, { SHOW_TEXT: 4 }),
    elementAt(x, y) {
      return html.descendants().findLast(el => {
        const r = el.getBoundingClientRect();
        return r.width && Math.round(r.left + r.width / 2) === x && Math.round(r.top + r.height / 2) === y;
      }) || null;
    },
  };
}

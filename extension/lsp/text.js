// Finds strings, comments and call arguments in Python and JavaScript without a full parser.
"use strict";

const MAX_REGEX = 1000; // a longer literal is read as division, so that odd lines stay cheap
const REGEX_AFTER_WORD = /(?:^|[^\w$.])(?:return|typeof|case|in|of|delete|void|throw|new|await|yield)$/;

// Returns { strings: [{ start, end, from, to }], code }. from/to delimit the content. `code` has the
// length of `text`, with strings filled with `"` and comments with spaces (newlines are kept).
function scan(text, lang) {
  const strings = [];
  const code = [];
  let copied = 0; // text before this is already in `code`
  const blank = (start, end, fill) => {
    code.push(text.slice(copied, start), text.slice(start, end).replace(/[^\r\n]/g, fill));
    copied = end;
  };
  const string = (start, from, to, end) => { strings.push({ start, end, from, to }); blank(start, end, '"'); };
  const python = lang === "python";
  const braces = []; // JS: open `{` count inside each enclosing `${`
  const n = text.length;
  let prev = ""; // JS: last code character that is not a space

  // Index of the closing `quote`, or where an unfinished string ends.
  const closing = (i, quote, multiline) => {
    while (i < n) {
      if (text[i] === "\\") { i += 2; continue; }
      if (text.startsWith(quote, i) || (!multiline && (text[i] === "\n" || text[i] === "\r"))) return i;
      i++;
    }
    return n;
  };
  // Consumes template text from `from` up to a backtick or `${`.
  const template = (start, from) => {
    let i = from;
    while (i < n && text[i] !== "`" && !text.startsWith("${", i)) i += text[i] === "\\" ? 2 : 1;
    i = Math.min(i, n);
    const substitution = text[i] === "$";
    const end = Math.min(n, i + (substitution ? 2 : 1));
    string(start, from, i, end);
    if (substitution) braces.push(0);
    prev = substitution ? "{" : '"';
    return end;
  };
  const regexEnd = (i) => {
    let set = false;
    const stop = Math.min(n, i + MAX_REGEX);
    for (i++; i < stop && text[i] !== "\n"; i++) {
      if (text[i] === "\\") i++;
      else if (text[i] === "[") set = true;
      else if (text[i] === "]") set = false;
      else if (text[i] === "/" && !set) return i + 1;
    }
    return -1;
  };

  let i = 0;
  while (i < n) {
    const c = text[i];
    if (python ? c === "#" : c === "/" && text[i + 1] === "/") {
      let end = i;
      while (end < n && text[end] !== "\n") end++;
      blank(i, end, " ");
      i = end;
    } else if (!python && c === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      const end = close < 0 ? n : close + 2;
      blank(i, end, " ");
      i = end;
    } else if (c === '"' || c === "'") {
      const quote = python && text.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      const from = i + quote.length;
      const to = closing(from, quote, quote.length === 3);
      const end = text.startsWith(quote, to) ? to + quote.length : to;
      string(i, from, to, end);
      prev = '"';
      i = end;
    } else if (python) {
      i++;
    } else if (c === "`") {
      i = template(i, i + 1);
    } else if (c === "}" && braces.length && braces.at(-1) === 0) {
      braces.pop();
      i = template(i, i + 1);
    } else {
      if (c === "/" && (!prev || "(,=:[!&|?{};+-*%~^<>".includes(prev) || REGEX_AFTER_WORD.test(text.slice(Math.max(0, i - 20), i).trimEnd()))) {
        const end = regexEnd(i);
        if (end > 0) { blank(i, end, '"'); prev = '"'; i = end; continue; }
      }
      if (braces.length && c === "{") braces[braces.length - 1]++;
      if (braces.length && c === "}") braces[braces.length - 1]--;
      if (!/\s/.test(c)) prev = c;
      i++;
    }
  }
  code.push(text.slice(copied));
  return { strings, code: code.join("") };
}

// An open or on-disk source file.
class Source {
  constructor(text, lang) {
    this.text = text;
    this.lang = lang;
  }
  get scanned() { return (this._scanned ??= scan(this.text, this.lang)); }
  get code() { return this.scanned.code; }
  get strings() { return this.scanned.strings; }
  content(s) { return this.text.slice(s.from, s.to); }
  get lines() {
    if (!this._lines) {
      this._lines = [0];
      for (const m of this.text.matchAll(/\r\n|\r|\n/g)) this._lines.push(m.index + m[0].length);
    }
    return this._lines;
  }
  offset({ line, character }) {
    if (line >= this.lines.length) return this.text.length;
    let end = this.lines[line + 1] ?? this.text.length;
    if (line + 1 < this.lines.length) end -= this.text.startsWith("\r\n", end - 2) ? 2 : 1;
    return Math.min(this.lines[line] + character, end);
  }
  position(offset) {
    let lo = 0, hi = this.lines.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lines[mid] <= offset) lo = mid; else hi = mid - 1;
    }
    return { line: lo, character: offset - this.lines[lo] };
  }
  stringAt(offset) { return this.strings.find((s) => s.from <= offset && offset <= s.to); }

  // The identifier touching `offset`, or null.
  wordAt(offset) {
    let start = offset, end = offset;
    while (start > 0 && /\w/.test(this.code[start - 1])) start--;
    while (end < this.code.length && /\w/.test(this.code[end])) end++;
    return start < end ? { start, end, word: this.code.slice(start, end) } : null;
  }

  // For a string that is an argument (or in a list that is one):
  // { callee, name, index, args }, where `name` is the keyword used, if any.
  callAt(string) {
    const { code } = this;
    let depth = 0, inList = false, open = string.start - 1;
    for (; open >= 0; open--) {
      const c = code[open];
      if (")]}".includes(c)) depth++;
      else if ("([{".includes(c)) {
        if (depth) depth--;
        else if (c === "[" && !inList) inList = true;
        else if (c === "(") break;
        else return null;
      }
    }
    if (open < 0) return null;
    const callee = /([\w$.]+)\s*$/.exec(code.slice(Math.max(0, open - 200), open));
    if (!callee) return null;
    const args = [];
    let start = open + 1;
    depth = 0;
    for (let i = start; i <= string.start; i++) {
      if (i === string.start || (code[i] === "," && !depth)) {
        const name = /^\s*(\w+)\s*=(?!=)/.exec(code.slice(start, i));
        args.push({ start: name ? start + name[0].length : start, end: i, name: name && name[1] });
        start = i + 1;
      } else if ("([{".includes(code[i])) depth++;
      else if (")]}".includes(code[i])) depth--;
    }
    const last = args.at(-1);
    if (!/^\s*(?:\[[^()[\]{}]*)?$/.test(code.slice(last.start, last.end))) return null; // part of an expression
    return { callee: callee[1], name: last.name, index: args.length - 1, args };
  }
  // The value of an argument that is exactly one string, else null.
  literal(arg) {
    const s = this.strings.find((x) => x.start >= arg.start && x.end <= arg.end);
    return s && !this.code.slice(arg.start, s.start).trim() && !this.code.slice(s.end, arg.end).trim() ? this.content(s) : null;
  }
}

module.exports = { Source };

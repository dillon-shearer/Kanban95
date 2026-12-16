const el = (tag, cls, ...kids) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  e.append(...kids);
  return e;
};

function inline(s) {
  const out = [];
  let text = '';
  const flush = () => { if (text) out.push(text); text = ''; };
  let i = 0;
  while (i < s.length) {
    if (s[i] === '`') {
      let n = 1;
      while (s[i + n] === '`') n++;
      const close = new RegExp(`(?<!\`)\`{${n}}(?!\`)`, 'g');
      close.lastIndex = i + n;
      const m = close.exec(s);
      if (m && m.index > i + n) {
        flush();
        out.push(el('code', null, s.slice(i + n, m.index)));
        i = m.index + n;
      } else {
        text += s.slice(i, i + n);
        i += n;
      }
      continue;
    }
    if (s.startsWith('**', i)) {
      const j = s.indexOf('**', i + 2);
      const body = j === -1 ? '' : s.slice(i + 2, j);
      if (body && body.trim() === body) {
        flush();
        out.push(el('b', null, ...inline(body)));
        i = j + 2;
      } else {
        text += '**';
        i += 2;
      }
      continue;
    }
    text += s[i++];
  }
  flush();
  return out;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING = /^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const BULLET = /^ {0,3}[-*+][ \t]+(.*)$/;
const NUMBER = /^ {0,3}(\d{1,9})[.)][ \t]+(.*)$/;
const LITERAL = /^( {4}|\t| {0,3}\|)/;
const special = (l) => LITERAL.test(l) || HEADING.test(l) || BULLET.test(l) || NUMBER.test(l);

export function markdown(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const closing = (i) => {
    const mark = FENCE.exec(lines[i])?.[1];
    if (!mark) return -1;
    const end = new RegExp(`^ {0,3}\\${mark[0]}{${mark.length},}[ \\t]*$`);
    return lines.findIndex((l, j) => j > i && end.test(l));
  };
  const root = el('div', 'k95-md');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const end = closing(i);
    if (end !== -1) {
      root.append(el('pre', null, lines.slice(i + 1, end).join('\n')));
      i = end + 1;
    } else if (LITERAL.test(line)) {
      const start = i;
      while (i < lines.length && LITERAL.test(lines[i])) i++;
      root.append(el('pre', null, lines.slice(start, i).join('\n')));
    } else if (HEADING.test(line)) {
      root.append(el('div', 'k95-md-h', ...inline(HEADING.exec(line)[1])));
      i++;
    } else if (BULLET.test(line) || NUMBER.test(line)) {
      const re = BULLET.test(line) ? BULLET : NUMBER;
      const list = el(re === BULLET ? 'ul' : 'ol');
      if (re === NUMBER) list.start = Number(NUMBER.exec(line)[1]);
      for (let m; i < lines.length && (m = re.exec(lines[i])); i++) list.append(el('li', null, ...inline(m[m.length - 1])));
      root.append(list);
    } else {
      const p = el('p', null, ...inline(line));
      for (i++; i < lines.length && lines[i].trim() && !special(lines[i]) && closing(i) === -1; i++) p.append('\n', ...inline(lines[i]));
      root.append(p);
    }
  }
  return root;
}

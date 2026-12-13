'use strict';

(function (root) {
  function offsetOfInvalidJson(source) {
    const spaces = /[ \r\n\t]*/y;
    const string = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
    const number = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?/y;
    let cursor = 0;
    const match = (pattern) => {
      pattern.lastIndex = cursor;
      if (!pattern.test(source)) return false;
      cursor = pattern.lastIndex;
      return true;
    };
    const fail = Symbol();
    function expect(ok) { if (!ok) throw fail; }
    function take(char) {
      if (source[cursor] !== char) return false;
      cursor++;
      return true;
    }
    function value(depth) {
      match(spaces);
      expect(depth < 256);
      const object = take('{');
      if (object || take('[')) {
        const end = object ? '}' : ']';
        match(spaces);
        if (take(end)) return;
        do {
          match(spaces);
          if (object) {
            expect(match(string));
            match(spaces);
            expect(take(':'));
          }
          value(depth + 1);
          match(spaces);
        } while (take(','));
        expect(take(end));
        return;
      }
      const literal = { n: 'null', f: 'false', t: 'true' }[source[cursor]];
      if (literal) {
        for (const char of literal) expect(take(char));
      } else expect(match(string) || match(number));
    }
    try {
      value(0);
      match(spaces);
    } catch (error) {
      if (error !== fail) throw error;
    }
    return cursor;
  }

  function describeJsonError(source, message) {
    const coordinates = /line (\d+) column (\d+)/i.exec(message);
    if (coordinates) return { line: Number(coordinates[1]), column: Number(coordinates[2]) };
    const offset = /position (\d+)/i.exec(message);
    const lines = source.slice(0, offset ? Number(offset[1]) : offsetOfInvalidJson(source)).split('\n');
    return { line: lines.length, column: lines.at(-1).length + 1 };
  }

  if (typeof module !== 'undefined') module.exports = { describeJsonError };
  else root.EngineProfileJson = { describeJsonError };
})(globalThis);

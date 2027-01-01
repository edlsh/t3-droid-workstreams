// Whether a tool call in a script can run more than once. Says so whenever it is not certain that none can.

/** What Droid takes out before it runs the rest. The one setting here keeps nothing from an earlier script. */
const HEADER = /^(?:\/\/ @script: \{"startInBackground": ?(?:true|false)\}\n|\/\/ @input: [A-Za-z]\w* <<'([A-Z_]+)'\n(?:.*\n)*?\1\n)*/;
const OTHER_HEADER = /^\/\/\s*@(?:script|input)/m;
const COMMENT_STRING_OR_CHARACTER = /(\/\/.*|\/\*[^]*?\*\/)|"(?:\\[^]|[^"\\\n])*"|'(?:\\[^]|[^'\\\n])*'|[^]/y;
/** The text of a template, up to its end or to the next code in it. */
const TEMPLATE_TEXT = /(?:\\[^]|\$(?!\{)|[^`\\$])*(`|\$\{)/y;

/** What a division, a regular expression, a quote in one or a rare kind of comment leaves behind. What follows may then be code or text. */
const UNCLEAR = /[/\\"'`#]|<!--|-->/;
/** Ways to a tool that do not need the word `tools`. */
const OTHER_WAY = /\b(?:import|eval|Function|constructor|globalThis|this|arguments)\b/;
const WITHOUT_TOOLS = /\((?:(?!\btools\b)[^()])*\)/g;
const TOOLS = /\btools\b(?:(?:\.\w+)*\.(\w+)(?=\[\]|\())?/g;
const CALL_IN_PARAMETERS = /\)\s*(?:=>|\{)/;
/** All that can run code again: a loop, a class, or the body of a function or method. An `if` with a block looks like a method. */
const LOOP_OR_FUNCTION = /=>|\b(?:for|while|do|class)\b|\[\]\s*\{/;

export function mayRepeat(script: string): boolean {
  const program = script.replace(HEADER, '');
  let code = withoutTexts(program);
  if (OTHER_HEADER.test(program) || UNCLEAR.test(code) || OTHER_WAY.test(code)) return true;
  // From the inside out, so that the brackets that are left all have a tool call in them.
  for (let before = ''; before !== code; ) {
    before = code;
    code = code.replace(WITHOUT_TOOLS, '[]');
  }
  // Anything but `tools.name(...)` may give a tool another name, as `tools.valueOf()` does.
  const calls = [...code.matchAll(TOOLS)];
  if (calls.some(([, name]) => name === undefined || name in Function.prototype)) return true;
  // Scripts often loop over their results, after the last call.
  const from = code.search(LOOP_OR_FUNCTION);
  return CALL_IN_PARAMETERS.test(code) || (from >= 0 && calls.some(({ index }) => index > from));
}

/** The code with a 0 for every string, and the code inside a template in brackets. */
function withoutTexts(script: string): string {
  let code = '';
  let at = 0;
  /** For each template the code is inside of, the braces that are open in it. */
  const open: number[] = [];
  while (at < script.length) {
    const character = script[at];
    const resumes = character === '}' && open.at(-1) === 0;
    if (character === '`' || resumes) {
      TEMPLATE_TEXT.lastIndex = at + 1;
      const text = TEMPLATE_TEXT.exec(script);
      if (text === null) return `${code}\``;
      if (resumes) open.pop();
      if (text[1] !== '`') open.push(0);
      code += `${resumes ? ')' : ''} 0 ${text[1] === '`' ? '' : '('}`;
      at = TEMPLATE_TEXT.lastIndex;
      continue;
    }
    if (open.length > 0 && character === '{') open[open.length - 1]!++;
    if (open.length > 0 && character === '}') open[open.length - 1]!--;
    COMMENT_STRING_OR_CHARACTER.lastIndex = at;
    const [found, comment] = COMMENT_STRING_OR_CHARACTER.exec(script)!;
    code += comment !== undefined ? ' ' : found.length > 1 ? ' 0 ' : found;
    at = COMMENT_STRING_OR_CHARACTER.lastIndex;
  }
  return code;
}

import { StreamLanguage, indentService, syntaxTree, type IndentContext, type StreamParser } from "@codemirror/language";
import type { Extension } from "@codemirror/state";

const literal = /^(?:string|quote)(?:\.|$)/;

// These two upstream stream modes tokenize but leave indentation up to the editor.
function withIndent(parser: StreamParser<unknown>, closes: RegExp,
  opens: (context: IndentContext, from: number, text: string) => boolean): Extension {
  const language = StreamLanguage.define({
    ...parser,
    languageData: { ...parser.languageData, indentOnInput: closes },
  });
  return [language, indentService.of((context, pos) => {
    const tree = syntaxTree(context.state);
    const after = context.textAfterPos(pos);
    const first = after.search(/\S/);
    if (first >= 0 && literal.test(tree.resolveInner(pos + first, 1).name)) return null;
    const { from } = context.lineAt(pos);
    if (!from) return 0;
    const previous = context.lineAt(from - 1);
    let text = previous.text.trimEnd();
    const last = tree.resolveInner(previous.from + text.length, -1);
    if (last.name === "comment") text = text.slice(0, last.from - previous.from).trimEnd();
    const closing = closes.test(after);
    const delta = Number(opens(context, previous.from, text)) - Number(closing);
    return Math.max(0, context.lineIndent(previous.from) + delta * context.unit);
  })];
}

export function shellIndent(parser: StreamParser<unknown>): Extension {
  return withIndent(parser, /^\s*(?:fi|done|esac|else|elif|[})])\s*$/, (context, from, text) => {
    const last = syntaxTree(context.state).resolveInner(from + text.length, -1);
    if (literal.test(last.name) || last.name === "def" || last.name === "comment") return false;
    return /(?:^|[;\s])(?:then|do|else)$|^\s*case\b.*\bin$|(?:[({|]|\\)$/.test(text);
  });
}

export function tomlIndent(parser: StreamParser<unknown>): Extension {
  return withIndent(parser, /^\s*\]\s*$/, (context, from, text) => {
    let depth = 0;
    const to = from + text.length;
    if (from === to) return false;
    syntaxTree(context.state).iterate({ from, to, enter(node) {
      if (node.name !== "bracket") return;
      for (const char of context.state.sliceDoc(Math.max(from, node.from), Math.min(node.to, to))) {
        depth += char === "[" ? 1 : -1;
      }
    } });
    return depth > 0;
  });
}

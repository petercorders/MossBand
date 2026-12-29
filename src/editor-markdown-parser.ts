import { parser, Strikethrough, Table, TaskList } from "@lezer/markdown";

const markdown = parser.configure([Table, TaskList, Strikethrough]);

// Only send syntax ranges across the worker boundary. Text, URLs and code are
// always sliced from the same unsaved document that was passed to the parser.
export interface Part {
  name: string;
  from: number;
  to: number;
  children: Part[];
}

export function parseMarkdown(source: string): Part[] | null {
  const stack: Part[][] = [[]];
  let count = 0;
  try {
    markdown.parse(source).iterate({
      enter({ name, from, to }) {
        if (++count > 12000 || stack.length > 24) throw new RangeError();
        const children: Part[] = [];
        stack[stack.length - 1].push({ name, from, to, children });
        stack.push(children);
      },
      leave() { stack.pop(); },
    });
    return stack[0][0].children;
  } catch {
    return null;
  }
}

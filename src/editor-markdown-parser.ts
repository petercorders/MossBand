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
  // Bound long chains of block markers before the parser builds containers.
  const marker = / {0,3}(?:>|(?:[*+-]|\d{1,9}[.)]) +)/y;
  for (const line of source.split("\n")) {
    marker.lastIndex = 0;
    let depth = 0;
    while (marker.test(line)) if (++depth === 24) return null;
  }
  const stack: Part[][] = [[]];
  let count = 0, blockStart = 0;
  try {
    markdown.parse(source).iterate({
      enter({ name, from, to }) {
        if (++count > 16000 || stack.length > 24) throw new RangeError();
        if (stack.length === 2) blockStart = count;
        const children: Part[] = [];
        stack[stack.length - 1].push({ name, from, to, children });
        stack.push(children);
      },
      leave() {
        stack.pop();
        if (stack.length === 2 && count - blockStart > 1400) {
          const block = stack[1].at(-1)!;
          block.name = "Literal";
          block.children = [];
        }
      },
    });
    return stack[0][0].children;
  } catch {
    return null;
  }
}

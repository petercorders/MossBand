import { parseMarkdown } from "./editor-markdown-parser";

self.onmessage = (event: MessageEvent<string>) => self.postMessage(parseMarkdown(event.data));

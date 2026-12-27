import { indentUnit, StreamLanguage, type LanguageSupport } from "@codemirror/language";
import type { Extension } from "@codemirror/state";

type Load = (name: string) => Promise<Extension>;

const shell: Load = async () => {
  const [{ shell }, { shellIndent }] = await Promise.all([
    import("@codemirror/legacy-modes/mode/shell"),
    import("./editor-legacy-indent"),
  ]);
  return shellIndent(shell);
};
const docker: Load = async () => {
  const { dockerFile } = await import("@codemirror/legacy-modes/mode/dockerfile");
  return StreamLanguage.define(dockerFile);
};

const languages: readonly [RegExp, Load][] = [
  [/^(?:dockerfile|containerfile)(?:\..+)?$|\.(?:dockerfile|containerfile)$/, docker],
  [/\.[cm]?[jt]sx?$/, async (name) => (await import("@codemirror/lang-javascript")).javascript({
    typescript: /\.[cm]?tsx?$/.test(name),
    jsx: name.endsWith("x"),
  })],
  [/\.rs$/, async () => fourSpaces((await import("@codemirror/lang-rust")).rust())],
  [/\.(?:py|pyi|pyw)$/, async () => fourSpaces((await import("@codemirror/lang-python")).python())],
  [/\.go$/, async () => [(await import("@codemirror/lang-go")).go().language, indentUnit.of("\t")]],
  [/\.java$/, async () => fourSpaces((await import("@codemirror/lang-java")).java())],
  [/\.kts?$/, async () => [
    StreamLanguage.define((await import("@codemirror/legacy-modes/mode/clike")).kotlin), indentUnit.of("    "),
  ]],
  [/\.swift$/, async () => [
    StreamLanguage.define((await import("@codemirror/legacy-modes/mode/swift")).swift), indentUnit.of("    "),
  ]],
  [/\.(?:[ch]|cc|cpp|cxx|hh|hpp|hxx|inl)$/, async () => (await import("@codemirror/lang-cpp")).cpp().language],
  [/\.(?:html?|xhtml)$/, async () => (await import("@codemirror/lang-html")).html().language],
  [/\.css$/, async () => (await import("@codemirror/lang-css")).css().language],
  [/\.(?:json|geojson)$/, async () => (await import("@codemirror/lang-json")).json().language],
  [/\.(?:md|markdown|mdown|mkd)$/, async () => (await import("@codemirror/lang-markdown")).markdown({ completeHTMLTags: false })],
  [/\.ya?ml$/, async () => (await import("@codemirror/lang-yaml")).yaml().language],
  [/\.toml$|^cargo\.lock$|^pipfile$/, async () => {
    const [{ toml }, { tomlIndent }] = await Promise.all([
      import("@codemirror/legacy-modes/mode/toml"),
      import("./editor-legacy-indent"),
    ]);
    return tomlIndent(toml);
  }],
  [/\.(?:sh|bash|zsh|ksh|command)$|^\.(?:profile|bashrc|bash_profile|bash_login|bash_logout|zshenv|zprofile|zshrc|zlogin|zlogout|envrc)$/, shell],
  [/\.sql$/, async () => (await import("@codemirror/lang-sql")).sql().language],
];

function fourSpaces(support: LanguageSupport): Extension {
  return [support.language, indentUnit.of("    ")];
}

export function loadEditorLanguage(path: string): Promise<Extension> | undefined {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  return languages.find(([pattern]) => pattern.test(name))?.[1](name);
}

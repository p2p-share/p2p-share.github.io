import { useEffect, useRef, useState } from "react";
import { basicSetup } from "codemirror";
import { EditorState, StateField, type Extension, type RangeSet } from "@codemirror/state";
import { Decoration, EditorView, keymap, lineNumbers } from "@codemirror/view";
import { defaultHighlightStyle, indentUnit, StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import type { EditorThemeMode } from "../lib/appearance";
import { indentSelection, selectAll } from "@codemirror/commands";
import { openSearchPanel } from "@codemirror/search";
import { showMinimap } from "@replit/codemirror-minimap";
import { vim } from "@replit/codemirror-vim";
import { emacs } from "@replit/codemirror-emacs";
import type * as Y from "yjs";
import type { VersionLog } from "../types";

const languageExtensions: Record<string, () => Promise<Extension>> = {
  apl: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/apl")).apl),
  brainfuck: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/brainfuck")).brainfuck),
  c: async () => (await import("@codemirror/lang-cpp")).cpp(),
  clojure: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/clojure")).clojure),
  cmake: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/cmake")).cmake),
  cobol: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/cobol")).cobol),
  coffeescript: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/coffeescript")).coffeeScript),
  cpp: async () => (await import("@codemirror/lang-cpp")).cpp(),
  csharp: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/clike")).csharp),
  css: async () => (await import("@codemirror/lang-css")).css(),
  d: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/d")).d),
  dart: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/clike")).dart),
  dockerfile: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/dockerfile")).dockerFile),
  erlang: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/erlang")).erlang),
  fortran: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/fortran")).fortran),
  go: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/go")).go),
  groovy: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/groovy")).groovy),
  haskell: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/haskell")).haskell),
  html: async () => (await import("@codemirror/lang-html")).html(),
  javascript: async () => (await import("@codemirror/lang-javascript")).javascript({ jsx: true }),
  java: async () => (await import("@codemirror/lang-java")).java(),
  jsx: async () => (await import("@codemirror/lang-javascript")).javascript({ jsx: true }),
  json: async () => (await import("@codemirror/lang-json")).json(),
  julia: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/julia")).julia),
  kotlin: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/clike")).kotlin),
  lua: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/lua")).lua),
  markdown: async () => (await import("@codemirror/lang-markdown")).markdown(),
  objectivec: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/clike")).objectiveC),
  pascal: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/pascal")).pascal),
  perl: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/perl")).perl),
  powershell: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/powershell")).powerShell),
  protobuf: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/protobuf")).protobuf),
  python: async () => (await import("@codemirror/lang-python")).python(),
  r: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/r")).r),
  rust: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/rust")).rust),
  ruby: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/ruby")).ruby),
  sass: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/sass")).sass),
  scala: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/clike")).scala),
  shell: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/shell")).shell),
  sql: async () => (await import("@codemirror/lang-sql")).sql(),
  swift: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/swift")).swift),
  text: async () => [],
  toml: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/toml")).toml),
  tsx: async () =>
    (await import("@codemirror/lang-javascript")).javascript({ typescript: true, jsx: true }),
  typescript: async () =>
    (await import("@codemirror/lang-javascript")).javascript({ typescript: true, jsx: true }),
  vb: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/vb")).vb),
  xml: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/xml")).xml),
  yaml: async () => StreamLanguage.define((await import("@codemirror/legacy-modes/mode/yaml")).yaml),
};

export const languages = [
  ["apl", "APL"],
  ["brainfuck", "Brainfuck"],
  ["c", "C"],
  ["csharp", "C#"],
  ["cpp", "C++"],
  ["clojure", "Clojure"],
  ["cmake", "CMake"],
  ["cobol", "COBOL"],
  ["coffeescript", "CoffeeScript"],
  ["css", "CSS"],
  ["d", "D"],
  ["dart", "Dart"],
  ["dockerfile", "Dockerfile"],
  ["erlang", "Erlang"],
  ["fortran", "Fortran"],
  ["go", "Go"],
  ["groovy", "Groovy"],
  ["haskell", "Haskell"],
  ["html", "HTML"],
  ["java", "Java"],
  ["javascript", "JavaScript"],
  ["jsx", "JavaScript JSX"],
  ["json", "JSON"],
  ["julia", "Julia"],
  ["kotlin", "Kotlin"],
  ["lua", "Lua"],
  ["markdown", "Markdown"],
  ["objectivec", "Objective-C"],
  ["pascal", "Pascal"],
  ["perl", "Perl"],
  ["php", "PHP"],
  ["text", "Plain text"],
  ["powershell", "PowerShell"],
  ["protobuf", "Protocol Buffers"],
  ["python", "Python"],
  ["r", "R"],
  ["ruby", "Ruby"],
  ["rust", "Rust"],
  ["sass", "Sass / SCSS"],
  ["scala", "Scala"],
  ["shell", "Shell / Bash"],
  ["sql", "SQL"],
  ["swift", "Swift"],
  ["toml", "TOML"],
  ["typescript", "TypeScript"],
  ["tsx", "TypeScript TSX"],
  ["vb", "Visual Basic"],
  ["xml", "XML / SVG"],
  ["yaml", "YAML"],
] as const;

const editorPalettes: Record<EditorThemeMode, {
  dark: boolean;
  background: string;
  foreground: string;
  gutter: string;
  gutterText: string;
  activeLine: string;
  selection: string;
  cursor: string;
}> = {
  light: {
    dark: false, background: "#ffffff", foreground: "#27272a", gutter: "#ffffff",
    gutterText: "#71717a", activeLine: "#f4f4f5", selection: "#bfdbfe", cursor: "#2563eb",
  },
  dark: {
    dark: true, background: "#111113", foreground: "#e4e4e7", gutter: "#111113",
    gutterText: "#71717a", activeLine: "#18181b", selection: "#1e3a8a", cursor: "#60a5fa",
  },
  contrast: {
    dark: true, background: "#000000", foreground: "#ffffff", gutter: "#000000",
    gutterText: "#ffff00", activeLine: "#1a1a00", selection: "#005fcc", cursor: "#ffff00",
  },
  midnight: {
    dark: true, background: "#0b1020", foreground: "#dbeafe", gutter: "#080d1a",
    gutterText: "#64748b", activeLine: "#111a33", selection: "#1e3a8a", cursor: "#60a5fa",
  },
  forest: {
    dark: true, background: "#0d1712", foreground: "#d7eadf", gutter: "#09110d",
    gutterText: "#668575", activeLine: "#14251b", selection: "#24543a", cursor: "#4ade80",
  },
  solarized: {
    dark: false, background: "#fdf6e3", foreground: "#586e75", gutter: "#eee8d5",
    gutterText: "#93a1a1", activeLine: "#eee8d5", selection: "#c9d9d3", cursor: "#268bd2",
  },
};

const selectedLineDecoration = Decoration.line({ class: "cm-userSelectedLine" });
const selectedLineField = StateField.define<RangeSet<Decoration>>({
  create: (state) => selectedLineDecorations(state),
  update: (decorations, transaction) => (
    transaction.docChanged || transaction.selection
      ? selectedLineDecorations(transaction.state)
      : decorations
  ),
  provide: (field) => EditorView.decorations.from(field),
});

function selectedLineDecorations(state: EditorState): RangeSet<Decoration> {
  const selectedLines = new Set<number>();
  for (const range of state.selection.ranges) {
    if (range.empty) continue;
    const firstLine = state.doc.lineAt(range.from).number;
    // A selection ending exactly at the start of a line belongs to the
    // previous line. At the end of the document, keep the final line included.
    const endPosition = range.to > range.from
      && range.to < state.doc.length
      && range.to === state.doc.lineAt(range.to).from
      ? range.to - 1
      : range.to;
    const lastLine = state.doc.lineAt(endPosition).number;
    for (let line = firstLine; line <= lastLine; line += 1) selectedLines.add(line);
  }
  return Decoration.set(
    [...selectedLines]
      .sort((a, b) => a - b)
      .map((line) => selectedLineDecoration.range(state.doc.line(line).from)),
  );
}

export function CodeEditor({
  text,
  language,
  dark,
  fontSize,
  lineWrap,
  themeMode,
  tabSize,
  keyBinding,
  minimap,
  readOnly,
  largeDocument,
  logs,
  fileId,
  fileName,
  peerId,
  author,
  authorColor,
}: {
  text: Y.Text;
  language: string;
  dark: boolean;
  fontSize: number;
  lineWrap: boolean;
  themeMode: EditorThemeMode;
  tabSize: number;
  keyBinding: "standard" | "vim" | "emacs";
  minimap: boolean;
  readOnly: boolean;
  largeDocument: boolean;
  logs: Y.Array<VersionLog>;
  fileId: string;
  fileName: string;
  peerId: string;
  author: string;
  authorColor: string;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [languageExtension, setLanguageExtension] = useState<Extension>([]);

  useEffect(() => {
    let active = true;
    void (languageExtensions[language] ?? languageExtensions.text)().then((extension) => {
      if (active) setLanguageExtension(extension);
    });
    return () => {
      active = false;
    };
  }, [language]);

  useEffect(() => {
    if (!hostRef.current) return;
    const localOrigin = Symbol("codemirror");
    let applyingRemote = false;
    const palette = editorPalettes[themeMode];
    const theme = EditorView.theme(
      {
        "&": {
          height: "100%",
          color: palette.foreground,
          backgroundColor: palette.background,
          fontSize: `${fontSize}px`,
        },
        ".cm-content": {
          fontFamily: '"JetBrains Mono", "SFMono-Regular", Consolas, monospace',
          padding: "20px 0 40vh",
          caretColor: palette.cursor,
        },
        ".cm-cursor, .cm-dropCursor": { borderLeftColor: palette.cursor },
        ".cm-gutters": {
          backgroundColor: palette.gutter,
          color: palette.gutterText,
          border: "none",
          minWidth: "48px",
        },
        ".cm-activeLine, .cm-activeLineGutter": {
          backgroundColor: palette.activeLine,
        },
        ".cm-selectionBackground, ::selection": {
          backgroundColor: `${palette.selection} !important`,
        },
        ".cm-line.cm-userSelectedLine": {
          backgroundColor: `color-mix(in srgb, ${palette.selection} 24%, transparent)`,
        },
        ".cm-line.cm-userSelectedLine.cm-activeLine": {
          backgroundColor: `color-mix(in srgb, ${palette.selection} 34%, transparent)`,
        },
        ".cm-line": {
          paddingRight: "24px",
          transition: "background-color 90ms ease-out",
        },
        "&.cm-focused": { outline: "none" },
        ".cm-minimap-gutter": { opacity: "0.72" },
      },
      { dark: palette.dark },
    );
    const updateListener = EditorView.updateListener.of((update) => {
      if (!update.docChanged || applyingRemote) return;
      text.doc?.transact(() => {
        let offset = 0;
        update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
          const from = fromA + offset;
          const removed = toA - fromA;
          const value = inserted.toString();
          if (removed) {
            logs.push([{
              id: crypto.randomUUID(),
              fileId,
              fileName,
              peerId,
              author,
              color: authorColor,
              action: "delete",
              fromLine: update.startState.doc.lineAt(fromA).number,
              toLine: update.startState.doc.lineAt(Math.max(fromA, toA - 1)).number,
              text: update.startState.doc.sliceString(fromA, toA),
              timestamp: Date.now(),
            }]);
            text.delete(from, removed);
          }
          if (value) {
            const fromLine = update.startState.doc.lineAt(fromA).number;
            logs.push([{
              id: crypto.randomUUID(),
              fileId,
              fileName,
              peerId,
              author,
              color: authorColor,
              action: "insert",
              fromLine,
              toLine: fromLine + (value.match(/\n/g)?.length ?? 0),
              text: value,
              timestamp: Date.now(),
            }]);
          }
          if (value) text.insert(from, value);
          offset += value.length - removed;
        });
      }, localOrigin);
    });
    const state = EditorState.create({
      doc: text.toString(),
      extensions: [
        basicSetup,
        lineNumbers(),
        keymap.of([]),
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
        EditorState.tabSize.of(tabSize),
        indentUnit.of(" ".repeat(tabSize)),
        keyBinding === "vim" ? vim() : keyBinding === "emacs" ? emacs() : [],
        minimap && !largeDocument
          ? showMinimap.compute(["doc"], () => ({
              create: () => ({ dom: document.createElement("div") }),
              displayText: "blocks",
              showOverlay: "always",
            }))
          : [],
        largeDocument ? [] : languageExtension,
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        selectedLineField,
        theme,
        updateListener,
        lineWrap ? EditorView.lineWrapping : [],
      ],
    });
    const view = new EditorView({ state, parent: hostRef.current });
    const commands = (event: Event) => {
      const command = (event as CustomEvent<string>).detail;
      if (command === "find") openSearchPanel(view);
      if (command === "select-all") selectAll(view);
      if (command === "indent") indentSelection(view);
      if (command === "focus") view.focus();
    };
    window.addEventListener("p2p-editor-command", commands);
    const observer = (_event: Y.YTextEvent, transaction: Y.Transaction) => {
      if (transaction.origin === localOrigin) return;
      applyingRemote = true;
      let position = 0;
      for (const operation of _event.delta) {
        if (operation.retain) position += operation.retain;
        if (operation.delete) {
          view.dispatch({ changes: { from: position, to: position + operation.delete } });
        }
        if (typeof operation.insert === "string") {
          view.dispatch({ changes: { from: position, insert: operation.insert } });
          position += operation.insert.length;
        }
      }
      applyingRemote = false;
    };
    text.observe(observer);
    return () => {
      text.unobserve(observer);
      window.removeEventListener("p2p-editor-command", commands);
      view.destroy();
    };
  }, [text, languageExtension, dark, themeMode, fontSize, lineWrap, tabSize, keyBinding, minimap, readOnly, largeDocument, logs, fileId, fileName, peerId, author, authorColor]);

  return <div className="editor-host" ref={hostRef} aria-label="Collaborative code editor" />;
}

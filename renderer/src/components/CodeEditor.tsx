import React, { useEffect, useRef } from 'react';
import { EditorState, Compartment } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine, drawSelection } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import type { EditorTab } from '../types';

const cmTheme = EditorView.theme({
  '&': { height: '100%', fontSize: '13px', backgroundColor: '#0a0c10', color: '#e8edf3' },
  '.cm-content': { fontFamily: 'ui-monospace, "Cascadia Code", Consolas, monospace', padding: '10px 0 40px 0' },
  '.cm-gutters': { backgroundColor: '#0e1116', color: '#55616e', border: 'none' },
  '.cm-activeLine': { backgroundColor: 'rgba(121,192,255,0.06)' },
  '.cm-activeLineGutter': { backgroundColor: '#171c24', color: '#b7c0cc' },
  '.cm-selectionBackground': { backgroundColor: 'rgba(121,192,255,0.28)' },
  '&.cm-focused': { outline: 'none' },
}, { dark: true });

const cmHighlight = HighlightStyle.define([
  { tag: t.keyword, color: '#d2a8ff' },
  { tag: t.string, color: '#a5d6a7' },
  { tag: t.number, color: '#f8c555' },
  { tag: t.comment, color: '#55616e', fontStyle: 'italic' },
  { tag: t.function(t.variableName), color: '#79c0ff' },
  { tag: t.typeName, color: '#79c0ff' },
  { tag: t.propertyName, color: '#e8edf3' },
  { tag: t.operator, color: '#b7c0cc' },
  { tag: t.punctuation, color: '#7d8a99' },
]);

function langFor(path: string) {
  const ext = path.split('.').pop()?.toLowerCase() || '';
  if (['js', 'ts', 'jsx', 'tsx', 'mjs', 'cjs'].includes(ext)) return javascript({ typescript: ['ts', 'tsx'].includes(ext), jsx: ['jsx', 'tsx'].includes(ext) });
  if (ext === 'json') return json();
  if (ext === 'md' || ext === 'markdown') return markdown();
  return undefined;
}

interface Props {
  tab: EditorTab | null;
  onChange: (content: string) => void;
  onCursor: (line: number, col: number) => void;
  onSave: () => void;
}

export function CodeEditor({ tab, onChange, onCursor, onSave }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const langComp = useRef(new Compartment());
  const editableComp = useRef(new Compartment());
  const cbRef = useRef({ onChange, onCursor, onSave });
  cbRef.current = { onChange, onCursor, onSave };

  // create view once
  useEffect(() => {
    if (!hostRef.current || viewRef.current) return;
    const state = EditorState.create({
      doc: '',
      extensions: [
        lineNumbers(),
        highlightActiveLine(),
        drawSelection(),
        history(),
        syntaxHighlighting(cmHighlight),
        highlightSelectionMatches(),
        keymap.of([
          ...defaultKeymap,
          ...historyKeymap,
          ...searchKeymap,
          indentWithTab,
          {
            key: 'Mod-s',
            run: () => { cbRef.current.onSave(); return true; },
          },
        ]),
        langComp.current.of([]),
        editableComp.current.of(EditorView.editable.of(true)),
        cmTheme,
        EditorView.lineWrapping,
        EditorView.updateListener.of((vu) => {
          if (vu.docChanged) cbRef.current.onChange(vu.state.doc.toString());
          if (vu.selectionSet || vu.docChanged) {
            const sel = vu.state.selection.main;
            const line = vu.state.doc.lineAt(sel.head);
            cbRef.current.onCursor(line.number, sel.head - line.from + 1);
          }
        }),
      ],
    });
    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;
    return () => { view.destroy(); viewRef.current = null; };
  }, []);

  // sync external changes (tab switch / agent apply / revert)
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const doc = tab ? tab.content : '';
    if (view.state.doc.toString() !== doc) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: doc } });
    }
    const lang = tab ? langFor(tab.path) : undefined;
    view.dispatch({ effects: langComp.current.reconfigure(lang ? [lang] : []) });
    view.dispatch({ effects: editableComp.current.reconfigure(EditorView.editable.of(!(tab?.readOnly))) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab?.path, tab?.content, tab?.readOnly]);

  return <div ref={hostRef} className="cm-host" aria-label="Code editor" />;
}

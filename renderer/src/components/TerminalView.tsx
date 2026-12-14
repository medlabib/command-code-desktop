import React, { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { api, onEvent } from '../api';

interface Props { active: boolean; }

export function TerminalView({ active }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const sessionRef = useRef<string | null>(null);
  const [status, setStatus] = useState('starting…');

  useEffect(() => {
    if (!hostRef.current || termRef.current) return;
    const term = new Terminal({
      fontFamily: 'ui-monospace, "Cascadia Code", Consolas, monospace',
      fontSize: 12.5,
      theme: { background: '#0e1116', foreground: '#b7c0cc', cursor: '#7ee787', selectionBackground: 'rgba(121,192,255,0.3)' },
      convertEol: true,
      cursorBlink: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(hostRef.current);
    try { fit.fit(); } catch { /* noop */ }
    termRef.current = term;

    let disposed = false;
    (async () => {
      try {
        const r = await api<{ session: { id: string; buffer?: string } }>('/api/terminal/sessions', { method: 'POST', body: JSON.stringify({}) });
        if (disposed) return;
        sessionRef.current = r.session.id;
        if (r.session.buffer) term.write(r.session.buffer);
        setStatus('session ' + r.session.id);
      } catch (e) {
        setStatus('failed: ' + (e as Error).message);
        term.write('\r\n[terminal start failed: ' + (e as Error).message + ']\r\n');
      }
    })();

    const off = onEvent((evt) => {
      const e = evt as unknown as { type: string; sessionId?: string; text?: string; code?: number };
      if (e.sessionId !== sessionRef.current) return;
      if (e.type === 'terminal-output' && e.text) term.write(e.text.replace(/\n/g, '\r\n'));
      if (e.type === 'terminal-exit') { term.write('\r\n[exited ' + e.code + ']\r\n'); setStatus('exited ' + e.code); }
    });

    term.onData((data) => {
      const sid = sessionRef.current;
      if (!sid) return;
      // xterm sends keystrokes; send line-buffered (Enter-terminated) input.
      void api('/api/terminal/sessions/' + sid + '/input', { method: 'POST', body: JSON.stringify({ text: data }) }).catch(() => {});
    });

    const ro = new ResizeObserver(() => { try { fit.fit(); } catch { /* noop */ } });
    if (hostRef.current) ro.observe(hostRef.current);

    return () => {
      disposed = true;
      off();
      ro.disconnect();
      const sid = sessionRef.current;
      if (sid) void api('/api/terminal/sessions/' + sid + '/kill', { method: 'POST', body: JSON.stringify({}) }).catch(() => {});
      term.dispose();
      termRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (active && termRef.current) {
      const t = setTimeout(() => termRef.current?.focus(), 60);
      return () => clearTimeout(t);
    }
  }, [active]);

  return (
    <div className="term-wrap">
      <div ref={hostRef} className="term-host" aria-label="Interactive terminal" />
      <div className="term-status dim small">{status}</div>
    </div>
  );
}

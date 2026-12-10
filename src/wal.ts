// Write-ahead log: one JSON line per processed (or given-up) seq, in processing order.
// On restart every night is rebuilt by replaying its lines through the same deterministic code.

import fs from 'node:fs';
import path from 'node:path';
import type { Session } from './session.ts';

export class Wal {
  file: string;
  fd: number | null = null;
  constructor(file: string) { this.file = file; }

  open(): void {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      this.fd = fs.openSync(this.file, 'a');
    } catch (e) {
      console.error('WAL disabled (cannot open file); continuing in memory only', e);
      this.fd = null;
    }
  }

  append(sid: string, seq: number, ev: Record<string, any> | null): void {
    if (this.fd === null) return;
    try {
      const { __t, ...clean } = ev ?? ({} as any);
      fs.writeSync(this.fd, JSON.stringify({ sid, seq, ev: ev ? clean : null }) + '\n');
    } catch (e) { console.error('wal write failed', e); }
  }

  replayInto(make: (start: Record<string, any>) => Session, sessions: Map<string, Session>): number {
    if (!this.file || !fs.existsSync(this.file)) return 0;
    let n = 0;
    for (const line of fs.readFileSync(this.file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const { sid, seq, ev } = JSON.parse(line);
        let s = sessions.get(sid);
        if (!s) {
          if (!ev || ev.type !== 'SESSION_START') continue;
          s = make(ev);
        }
        s.replay(seq, ev);
        n++;
      } catch (e) { console.error('wal replay line failed', e); }
    }
    return n;
  }
}

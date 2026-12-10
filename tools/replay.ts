// Replays a night file (the Night 0 format) against a running service and diffs every graded field.
//   node tools/replay.ts <night.json> [baseUrl=http://localhost:8080] [--fresh-session]
// Deliveries of the same out-of-order/rush block are sent concurrently (with a small stagger); "seq" deliveries one by one.

import fs from 'node:fs';

export interface Delivery { event?: any; raw?: string; wave: string; block?: number; status: number; body: any; note?: string }
export interface Night { night: string; deliveries: Delivery[] }

const GRADED = ['decision', 'reason_codes', 'matched_rules', 'actions', 'balance_after'];

export function diff(exp: Delivery, status: number, body: any): string[] {
  const out: string[] = [];
  if (status !== exp.status) out.push(`status ${status} != ${exp.status}`);
  if (exp.body?.error !== undefined || body?.error !== undefined) {
    if (exp.body?.error !== body?.error) out.push(`error ${body?.error} != ${exp.body?.error}`);
    return out;
  }
  for (const k of GRADED) {
    const e = exp.body?.[k] ?? null, g = body?.[k] ?? null;
    if (JSON.stringify(e) !== JSON.stringify(g)) out.push(`${k}: got ${JSON.stringify(g)} expected ${JSON.stringify(e)}`);
  }
  if (exp.body?.facts === undefined) return out; // scenario does not grade facts for this event
  const ef = exp.body?.facts ?? {}, gf = body?.facts ?? {};
  for (const k of Object.keys(ef)) {
    if (JSON.stringify(ef[k]) !== JSON.stringify(gf[k] ?? null)) out.push(`facts.${k}: got ${JSON.stringify(gf[k])} expected ${JSON.stringify(ef[k])}`);
  }
  for (const k of Object.keys(gf)) if (!(k in ef) && gf[k] !== null && k.match(/^(f\.|txn\.|account\.|counterparty\.)/)) out.push(`facts.${k}: unexpected ${JSON.stringify(gf[k])}`);
  return out;
}

export type Sender = (raw: string) => Promise<{ status: number; body: any }>;

export function httpSender(base: string): Sender {
  return async (raw) => {
    const r = await fetch(base.replace(/\/$/, '') + '/decide', { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw });
    const text = await r.text();
    let body: any;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: r.status, body };
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function replayNight(night: Night, send: Sender, sessionSuffix = ''): Promise<{ checks: number; failures: string[] }> {
  const failures: string[] = [];
  let checks = 0;
  const ds = night.deliveries;
  let i = 0;
  while (i < ds.length) {
    // group consecutive deliveries that share a concurrent wave block
    const d0 = ds[i];
    const group: Delivery[] = [d0];
    if (d0.wave !== 'seq') {
      let j = i + 1;
      while (j < ds.length && ds[j].wave === d0.wave && ds[j].block === d0.block) group.push(ds[j++]);
    }
    i += group.length;
    const results = await Promise.all(group.map(async (d, k) => {
      if (k > 0) await sleep(Math.min(20 * k, 100));
      if (d.note === 'delay') await sleep(1700);
      const raw = d.raw ?? JSON.stringify(sessionSuffix ? { ...d.event, session_id: d.event.session_id + sessionSuffix } : d.event);
      const t0 = Date.now();
      const r = await send(raw);
      return { d, r, ms: Date.now() - t0 };
    }));
    for (const { d, r, ms } of results) {
      checks++;
      const problems = diff(d, r.status, r.body);
      if (ms > 8000) problems.push(`TIMEOUT ${ms}ms`);
      const label = `seq ${d.event?.seq ?? '?'} ${d.event?.type ?? 'raw'}${d.note ? ' [' + d.note + ']' : ''}`;
      for (const p of problems) failures.push(`${night.night} ${label}: ${p}`);
    }
  }
  return { checks, failures };
}

if (import.meta.main) {
  const file = process.argv[2];
  const base = process.argv[3] ?? 'http://localhost:8080';
  const night: Night = JSON.parse(fs.readFileSync(file, 'utf8'));
  const suffix = process.argv.includes('--fresh-session') ? '-' + Date.now() : '';
  const { checks, failures } = await replayNight(night, httpSender(base), suffix);
  for (const f of failures) console.log('FAIL', f);
  console.log(`${night.night}: ${checks} deliveries, ${failures.length} field mismatches`);
  process.exit(failures.length ? 1 : 0);
}

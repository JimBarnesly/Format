import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createProviderProgress } from '../provider-progress.mjs';
const { records } = JSON.parse(readFileSync(new URL('./fixtures/spotiflac-0.7.0.json', import.meta.url)));
function fixture() {
  const state = { progress: 0 }; let time = 0;
  const parser = createProviderProgress(state, { now: () => time });
  return { state, parser, feed(text, stream) { time += 10; parser.feed(text, stream); return time; } };
}

test('source-derived boxed headers and decimal CR byte bars survive every UTF-8 split', () => {
  const input = Buffer.from(records.header + records.decimal + records.advanced + records.unknownTotal + records.nextHeader);
  for (let split = 0; split <= input.length; split++) {
    const f = fixture();
    f.feed(input.subarray(0, split)); f.feed(input.subarray(split));
    assert.equal(f.state.trackNumber, 2, `split ${split}`);
    assert.equal(f.state.totalTracks, 10);
    assert.equal(f.state.progress, 10);
    assert.equal(f.state.currentTrack, 'Track 2');
    assert.ok(!JSON.stringify(f.state).includes('Fixture'));
  }
  const f = fixture();
  for (const byte of input) f.feed(Buffer.from([byte]));
  assert.equal(f.state.trackNumber, 2);
});

test('byte advancement is activity even with unchanged rounded percentage; repeats and regressions are not', () => {
  const f = fixture();
  f.feed(records.header); f.feed(records.decimal);
  const previous = f.state.progress;
  const bytesOnly = records.advanced.replace('1.2%', '1.1%');
  const advancedAt = f.feed(bytesOnly);
  assert.equal(f.parser.lastProgressAt, advancedAt);
  assert.equal(f.state.progress, previous);
  for (const text of [bytesOnly, records.decimal, records.header, records.zero, 'noise\r', 'Progress: 99%\n', 'Error: fixture\n']) f.feed(text);
  assert.equal(f.parser.lastProgressAt, advancedAt);
  const nextAt = f.feed(records.nextHeader);
  assert.equal(f.parser.lastProgressAt, nextAt);
  const nextByteAt = f.feed(records.decimal);
  assert.equal(f.parser.lastProgressAt, nextByteAt);
});

test('failure classification is stream-local, fragment-safe and ignores title text', () => {
  for (const [name, expected] of [['timeout','network_timeout'], ['forbidden','http_forbidden'], ['rateLimited','rate_limited'], ['unknownFailure','provider_error']]) {
    const input = Buffer.from(records[name]);
    for (let split = 0; split <= input.length; split++) {
      const f = fixture();
      f.feed(input.subarray(0, split),'stderr');
      f.feed(records.header.replace('Fixture title','Error: Read timed out'),'stdout');
      f.feed(input.subarray(split),'stderr');
      assert.deepEqual(f.parser.failureClasses,[expected],`${name} split ${split}`);
      assert.ok(!JSON.stringify(f.state).includes('timed out'));
    }
  }
});

test('EOF classifies a final unterminated error without publishing its text', () => {
  const f = fixture();
  f.feed(records.timeout.trimEnd(),'stderr');
  assert.equal(typeof f.parser.end,'function','adapter must flush diagnostics at child close');
  f.parser.end();
  assert.deepEqual(f.parser.failureClasses,['network_timeout']);
  assert.equal(f.parser.lastProgressAt,0);
});

test('oversized arbitrary lines cannot turn a retained suffix into progress', () => {
  const f = fixture();
  f.feed('x'.repeat(5000));
  f.feed('│ [1/10] Fixture │'.padStart(4096,' '));
  f.feed('\n');
  assert.equal(f.parser.lastProgressAt,0);
  assert.equal(f.state.trackNumber,undefined);
  const validAt=f.feed(records.header);
  assert.equal(f.parser.lastProgressAt,validAt);
});

test('ANSI fragments, independent pipes and misleading non-progress records do not refresh activity', () => {
  const f=fixture();
  const header=Buffer.from('\x1b[32m'+records.header+'\x1b[0m');
  for (const byte of header) f.feed(Buffer.from([byte]));
  const headerAt=f.parser.lastProgressAt;
  f.feed(records.decimal.slice(0,30),'stdout');
  f.feed('noise\r\n','stderr');
  const advancedAt=f.feed(records.decimal.slice(30),'stdout');
  assert.ok(advancedAt>headerAt);
  assert.equal(f.parser.lastProgressAt,advancedAt);
  for(const text of [records.repeated.replace('1.1/95.4','1.0/95.4').replace('1.2%', '1.1%'), records.source, records.header,
    records.nextHeader.replace('[2/10]','[2/11]'), records.nextHeader.replace('[2/10]','[11/10]'),
    'Track [2/10] untrusted title\n[SOURCE] noise\nProgress: 99%\n',
    records.decimal.replace('1.1%', '101.0%'), records.completed.replace('1.9/1.9','0.0/1.9')]) f.feed(text);
  assert.equal(f.parser.lastProgressAt,advancedAt);
  assert.ok(f.state.progress<100);
});

test('decimal percent advancement below byte-display precision is activity only with a stable total', () => {
  const f=fixture();
  f.feed(records.header);
  f.feed(records.decimal);
  const advancedAt=f.feed(records.decimal.replace('1.1%', '1.2%'));
  assert.equal(f.parser.lastProgressAt,advancedAt);
  const progress=f.state.progress;
  f.feed(records.decimal.replace('1.1%', '2.2%').replace('95.4 MB','47.7 MB'));
  assert.equal(f.parser.lastProgressAt,advancedAt,'shrinking total is not received data');
  assert.equal(f.state.progress,progress);
});

test('source banners expose only known provider names and never count as progress', () => {
  const f = fixture();
  f.feed(records.source);
  assert.equal(f.state.provider, 'qobuz');
  assert.equal(f.parser.lastProgressAt, 0);
  f.feed(records.official);
  assert.equal(f.state.provider, 'tidal');
  assert.equal(f.parser.lastProgressAt, 0);
  f.feed(records.source.replace('QOBUZ', 'SECRET_PROVIDER'));
  assert.equal(f.state.provider, 'tidal');
  assert.ok(!JSON.stringify(f.state).includes('fixture.invalid'));
});

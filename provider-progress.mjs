import { StringDecoder } from "node:string_decoder";

// SpotiFLAC 0.7.0 core/console.py and core/progress.py; not a log heartbeat.
// Bound incomplete records, and never expose provider-controlled text.
export function createProviderProgress(state, { now = Date.now } = {}) {
  const streams = new Map();
  let lastProgressAt = now();
  let trackNumber = 0;
  let totalTracks = 0;
  let downloadedMb = 0;
  let percentTotal = null;
  let percentHighWater = 0;
  const failures = new Set();
  const record = (raw, complete = true) => {
    const line = raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
    if (complete && /^\s*(?:✗|\[ERROR\]|ERROR\b|Error:|Failed:)/.test(line)) {
      failures.add(/Read timed out|Connection timeout \/ Unreachable/.test(line)
        ? "network_timeout" : /HTTP 403\b/.test(line) ? "http_forbidden"
          : /HTTP 429\b/.test(line) ? "rate_limited" : "provider_error");
    }
    const source = line.match(/^\s*(?:📡|💎)\s+(QOBUZ|AMAZON|TIDAL|DEEZER)\s+·/);
    if (source) state.provider = source[1].toLowerCase();
    const track = line.match(/^\s*│\s+\[(\d+)\/(\d+)\][^\r\n]*│\s*$/);
    if (track) {
      const number = Number(track[1]), total = Number(track[2]);
      if (Number.isSafeInteger(total) && total > 0 && total <= 100000
          && number > trackNumber && number <= total && (!totalTracks || total === totalTracks)) {
        trackNumber = number; totalTracks = total; downloadedMb = 0;
        percentTotal = null; percentHighWater = 0;
        state.trackNumber = number; state.totalTracks = total;
        state.currentTrack = `Track ${number}`;
        state.message = `Track ${number} of ${total}`;
        state.progress = Math.max(state.progress || 0, (number - 1) / total * 100);
        lastProgressAt = now();
      }
    }
    const bar = line.match(/^\s*\[[█░]{20}\]\s+(\d+\.\d+)%\s+(\d+\.\d+)\/(\d+\.\d+) MB\s+[\d.]+ MB\/s\s+ETA (?:\d+:\d+|--:--)\s+$/);
    const unknown = line.match(/^\s*↓ (\d+\.\d+) MB\s+·\s+[\d.]+ MB\/s\s+$/);
    if (trackNumber && (bar || unknown)) {
      const mb = Number(bar ? bar[2] : unknown[1]);
      const percent = bar ? Number(bar[1]) : 0;
      const total = bar ? Number(bar[3]) : null;
      const valid = Number.isFinite(mb) && (!bar || (percent <= 100 && Number.isFinite(total) && total >= mb));
      // A changing estimated total is not progress. Latch the first total and
      // percent high-water mark; fallback/replayed bars cannot keep us alive.
      if (valid && bar && percentTotal === null) percentTotal = total;
      const percentAdvanced = bar && total === percentTotal && mb >= downloadedMb && percent > percentHighWater;
      if (valid && (mb > downloadedMb || percentAdvanced)) {
        downloadedMb = Math.max(downloadedMb, mb);
        percentHighWater = Math.max(percentHighWater, percent);
        lastProgressAt = now();
        if (bar) state.progress = Math.max(state.progress || 0,
          Math.min(99, ((trackNumber - 1) + Number(bar[1]) / 100) / totalTracks * 100));
      }
    }
  };
  return {
    get lastProgressAt() { return lastProgressAt; },
    get failureClasses() { return [...failures].sort(); },
    end() {
      for (const input of streams.values()) {
        if (!input.overflow) record(input.pending + input.decoder.end());
      }
      streams.clear();
    },
    feed(chunk, stream = "stdout") {
      if (!streams.has(stream)) streams.set(stream, { decoder: new StringDecoder("utf8"), pending: "", overflow: false });
      const input = streams.get(stream);
      for (const char of input.decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))) {
        if (char === "\r" || char === "\n") {
          if (!input.overflow) record(input.pending);
          input.pending = ""; input.overflow = false;
        } else if (!input.overflow) {
          input.pending += char;
          if (input.pending.length > 4096) { input.pending = ""; input.overflow = true; }
        }
      }
      // Byte bars use flush=True, end="": don't wait for a subsequent CR.
      if (!input.overflow) record(input.pending, false);
    }
  };
}

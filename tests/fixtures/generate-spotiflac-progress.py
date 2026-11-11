"""Offline fixture generator: load only installed stdlib-only UI modules.
Usage: python3 -B tests/fixtures/generate-spotiflac-progress.py /path/to/SpotiFLAC
No package __init__, credentials, downloader, network or media access.
"""
import contextlib
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import sys
from types import SimpleNamespace

root = Path(sys.argv[1])
modules = {}
hashes = {}
for name in ('console', 'progress'):
    path = root / 'core' / (name + '.py')
    hashes['core/' + name + '.py'] = hashlib.sha256(path.read_bytes()).hexdigest()
    spec = importlib.util.spec_from_file_location('fixture_' + name, path)
    if spec is None or spec.loader is None:
        raise RuntimeError('Unable to load UI source')
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    modules[name] = module
console, progress = modules['console'], modules['progress']
clock = [100.0]
progress.time = SimpleNamespace(time=lambda: clock[0])

def capture(call):
    out = io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
        call()
    return out.getvalue()

callback = progress.ProgressCallback()
records = {}
records['header'] = capture(lambda: console.print_track_header(1, 10, 'Fixture title', 'Fixture artist', 'Fixture album'))
records['nextHeader'] = capture(lambda: console.print_track_header(2, 10, 'Other fixture title', 'Fixture artist', 'Fixture album'))
records['source'] = capture(lambda: console.print_source_banner('qobuz', 'https://fixture.invalid/api', 'HI_RES_LOSSLESS'))
records['official'] = capture(lambda: console.print_official_source('tidal', 'LOSSLESS'))
for name, current, total in [('zero', 0, 100_000_000), ('decimal', 1_100_000, 100_000_000), ('advanced', 1_200_000, 100_000_000), ('repeated', 1_200_000, 100_000_000), ('unknownTotal', 1_500_000, 0), ('completed', 2_000_000, 2_000_000)]:
    clock[0] += 1
    records[name] = capture(lambda: callback(current, total))
records['timeout'] = capture(lambda: console.print_api_failure('qobuz', 'https://fixture.invalid/api', 'Read timed out'))
records['forbidden'] = capture(lambda: console.print_api_failure('qobuz', 'https://fixture.invalid/api', '403 Client Error: Forbidden'))
records['rateLimited'] = capture(lambda: console.print_api_failure('tidal', 'https://fixture.invalid/api', 'HTTP 429 (rate limited)'))
records['unknownFailure'] = capture(lambda: console.print_api_failure('qobuz', 'https://fixture.invalid/api', 'Fixture opaque failure'))
print(json.dumps({'providerVersion': '0.7.0', 'sourceSha256': hashes, 'records': records}, ensure_ascii=False, indent=2))

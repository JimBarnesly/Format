# Format

Format is an open-source, local-first library for backing up owned physical
media while preserving the experience of choosing a complete work from a
shelf and playing it in its intended order. Records, tapes, CDs and digital
files are formats of the work—not a source for a random-track feed.

- Scans real audio metadata below `/home/jake/Music`.
- Streams audio with range request support.
- Extracts embedded cover art on demand.
- Opens into a persistent record store with personalised staff picks, genre
  crates, simulated stock turnover and special orders.
- Refreshes its cached library snapshot every 15 minutes; page loads read the latest completed snapshot without scanning.
- Keeps Navidrome on port 4533 as the full library backend.
- Tries authorised lossless providers in quality-first order: Qobuz, Amazon,
  Tidal, then Deezer. Existing files are retained by the downloader.
- Uses MusicBrainz release groups as the release identity source. A matching
  Apple Music catalogue URL is used only as the SpotiFLAC metadata handoff;
  Spotify search is not part of the acquisition path.

Run directly:

```bash
npm start
```

Open `http://192.168.68.60:4534/`.

## The record store

The **Record Store** page is a small, changing shop. **Your collection** remains
the complete owned library, with the existing whole-album player.

- **Staff picks** analyse album artists and genres in the scanned library.
  ListenBrainz supplies similar artists; MusicBrainz supplies release identities,
  album catalogues and genre matches. Recommendations exclude albums
  already owned and include a note explaining their connection to the collection.
  No API credentials are required. Where ListenBrainz album rankings are restricted,
  Format looks up the matched artist's albums through MusicBrainz instead.
  Cover Art Archive supplies sleeves;
  records without artwork receive a typographic sleeve.
- **Browse the crates** selects a random, finite stock for each genre. Reopening
  the page or restarting Format keeps that stock. Simulated customers buy records
  over elapsed real time and new records replace them from the cached catalogue.
  The default turnover is approximately 8% per day, not 8% per visit. No background
  scheduler is needed for the simulation.
- **At the counter**, search for an album or artist. Search results do not become
  instant stock. An unavailable record requires a special order with a saved
  arrival date, normally two to five days later. Ready orders stay reserved until
  collected; refreshing or changing devices does not shorten the wait.
- **Choose a record** from current stock or collect an arrived order. Owned audio
  plays through Format. An external album enters the existing acquisition queue
  only when explicitly collected. Metadata and a simulated delivery do not imply
  that audio is available: Format still validates the files before publishing
  them to the playable collection. Failed acquisition can be retried at the counter.

The store is shared by browsers connected to this Format server. Stock, orders,
selections and recommendation state are persisted in `DATA_DIR/record-store.json`.
Provider responses are cached separately in `DATA_DIR/store-catalogue-cache.json`.
Both files are covered by the existing `/data` container mount. Back up these files
with the other Format state to preserve the shop. Provider outages retain existing
stock and orders; only selected artist names/identifiers and catalogue queries are
sent to the metadata services, never audio or local file paths.

Optional environment settings:

| Setting | Default | Meaning |
| --- | --- | --- |
| `STORE_CRATE_SIZE` | `24` | Maximum records in a genre crate. |
| `STORE_DAILY_TURNOVER` | `0.08` | Approximate fraction of stock sold per day. |
| `STORE_ORDER_MIN_DAYS` | `2` | Shortest special-order wait. |
| `STORE_ORDER_MAX_DAYS` | `5` | Longest special-order wait. |
| `STORE_OFFLINE` | `false` | Disable new store-provider network requests. |

Provider work runs outside inventory transactions and does not block library
playback. Refreshes are coalesced and cached; the refresh button cannot reshuffle
the shop. MusicBrainz requests share the application's paced queue, and
ListenBrainz requests have a separate paced queue. Tests inject clocks and provider
fixtures, so verifying multi-day delivery and turnover never waits for real days
or contacts external services.

Container release checks build and run the same non-root image used for deployment. The image includes FFmpeg, ffprobe, and SpotiFLAC 0.7.0; `/music`, `/cache`, and `/data` must be writable by UID/GID 1000 when mounted. `SPOTIFLAC_BIN` and `SPOTIFLAC_CWD` may override the packaged downloader for a controlled deployment. The Compose profile mounts the owned music library read-write because completed acquisitions are published beneath `MUSIC_ROOT`.

Keyboard playback follows the useful YouTube conventions: `Space`/`K`
toggles playback, `J`/`L` selects the previous/next track, `M` toggles mute,
up/down changes volume, `0`–`9` seeks by percentage, `Home`/`End` seeks to the
ends, and `F` toggles fullscreen. On the Library page left/right remains
reserved for moving through Cover Flow and Enter plays the centred album.
Network interruptions retry the current track with capped backoff instead of
advancing the album. An unreadable file is retried once, then skipped so the
rest of the album can continue; the player announces either condition.

## Raspberry Pi 4B touchscreen player

The `player/rpi4` bundle configures Raspberry Pi OS Bookworm Desktop as a
full-screen Format player using the Pi's default USB or I2S DAC. See
`player/rpi4/README.md` for installation and audio-output checks. The music
library and Format service remain on this gateway.

The Metadata page links to MusicBrainz Picard Web at
`http://192.168.68.60:8086/`. A separate Picard instance checks for new album
folders every five minutes and rechecks the complete library every 24
hours. It clusters and looks up tags first, falls back to acoustic scanning,
and saves matched files only. Ambiguous files remain untouched for manual
review in Picard Web. Both Picard containers mount `/home/jake/Music`
read-write; Format and Navidrome remain read-only consumers.

## Reliability baseline

Format follows the useful core behaviours established by Lidarr, Navidrome,
MusicBrainz and Subsonic-style music servers:

- metadata-driven artist, album and track indexing;
- local search and byte-range playback;
- exact release identity through MusicBrainz;
- persistent, visible and cancellable acquisition queues;
- missing-track detection and repair eligibility;
- quality-first provider fallback without overwriting existing files;
- verified completion: a zero exit code alone never marks an album complete;
- safe file/path handling and recoverable deletion.

## Shadow library

Format keeps one persistent shadow record for every detected or requested
album. New downloads remain in isolated staging and incomplete albums remain
outside the playable carousel. An album is published only after its selected
MusicBrainz release has an authoritative track manifest and every manifest
entry maps to a validated local file.

The Downloads page reads the shadow records directly and exposes their track
manifests. Legacy track totals are never sufficient proof for deletion, and
duplicate removal is report-only until two files are confirmed to represent
the same MusicBrainz recording. Automatic shadow repair is controlled by
`SHADOW_REPAIR_ENABLED=true`; leave it disabled while auditing a migrated
library.

MusicBrainz calls are proactively paced above one request per second and use a
versioned application User-Agent. Future quality upgrades must stage and inspect
a candidate before replacing a lower-quality file.

## Tests

```bash
npm run verify
```

The suite uses a temporary music library and mock downloader. It never modifies
the live library. It covers metadata scanning, inconsistent provider tags,
incomplete albums, full and ranged playback, path traversal rejection, album
archives, one-click acquisition, false-success rejection, queue cancellation,
rescanning, and unknown-target handling.

Feature references:

- https://lidarr.audio/
- https://www.navidrome.org/docs/usage/library/tagging/
- https://musicbrainz.org/doc/MusicBrainz_API
- https://docs.subsonic.org/pages/features.jsp

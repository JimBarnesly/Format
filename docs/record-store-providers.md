# Record store discovery providers

The store uses public MusicBrainz and ListenBrainz reads. It does not need account credentials and sends selected artist names/IDs and genre queries, rather than audio files or local filesystem paths.

## Staff picks

Format counts unique albums by album artist, selects up to three seed artists with a preference for genre variety, and resolves their MusicBrainz IDs. Ambiguous name matches are skipped unless local genre metadata distinguishes them. ListenBrainz supplies similar artists through `/1/lb-radio/artist/{mbid}`. Format first tries `/1/popularity/top-release-groups-for-artist/{mbid}` for ranked albums; when that service is unavailable, MusicBrainz supplies the matched artist's discography. Owned records are excluded by release-group MBID and normalized artist/title, including common edition suffixes. Each shelf has at most six picks and at most two by one artist.

During live verification on 3 December 2026, ListenBrainz's ranked-album endpoint returned HTTP 401 for some artists with an explicit message requiring an authentication token, while artist similarity remained available. Format handles this without credentials: one denial disables further ranked-album network attempts for that process, while cached ranking data remains usable. The matching relationship still comes from ListenBrainz; album metadata comes from MusicBrainz. Such records carry `metadataSource: "musicbrainz"`, have no inferred popularity score, and explain the two sources in their staff note. No ranking is claimed for the discography fallback.

When similarity is unavailable or yields few candidates, MusicBrainz release-group tag searches can supply clearly labelled genre matches. Cached matches survive provider outages. Recommendation notes identify the actual seed and provider; they do not invent descriptions of how albums sound. ListenBrainz tags must carry a genre MBID to become album genres, so mood and other freeform tags are excluded.

## Genre stock and special orders

Genre searches use MusicBrainz `tag` plus `primarytype:album`. The store samples from the returned candidate pool and persists stock independently of the provider cache. Special-order searches accept album/artist words or `Artist - Album`. Every user term is escaped as a quoted Lucene value.

Album identity is the MusicBrainz **release-group** MBID. Covers use the corresponding Cover Art Archive `release-group/{mbid}/front-500` endpoint. Missing artwork should show the application's sleeve placeholder. These services provide metadata and recommendations, not licensed audio files.

## Reliability

The shared server MusicBrainz client serializes and paces its requests. The store's ListenBrainz queue allows at most one request every 1.1 seconds, including retries, and honors retry/rate-reset headers. Each call has an eight-second abort timeout; each operation has a thirty-second budget and an eighteen-request ceiling. JSON response caches are written atomically, normally kept fresh for seven days, and can be used for up to sixty days during an outage. Artist resolution caches last thirty days; order-search caches last one day. A malformed response is treated as failure, not an empty catalogue. Test mode never performs external requests.

## Official references

- [MusicBrainz API and identification requirements](https://musicbrainz.org/doc/MusicBrainz_API)
- [MusicBrainz release-group search fields](https://musicbrainz.org/doc/MusicBrainz_API/Search#Release_Group)
- [MusicBrainz rate limits](https://musicbrainz.org/doc/MusicBrainz_API/Rate_Limiting)
- [ListenBrainz artist-radio matching](https://listenbrainz.readthedocs.io/en/latest/users/api/core.html)
- [ListenBrainz ranked release groups](https://listenbrainz.readthedocs.io/en/latest/users/api/popularity.html)
- [ListenBrainz rate limits and user agent](https://listenbrainz.readthedocs.io/en/latest/users/api/index.html)
- [Cover Art Archive endpoints](https://musicbrainz.org/doc/Cover_Art_Archive/API)

Last.fm is not required. Its [26 November 2026 API announcement](https://support.last.fm/t/api-update-pro-will-not-be-required-to-use-scrobbling-methods/121188) requires the key owner's Pro subscription for non-scrobbling methods from 1 December 2026.

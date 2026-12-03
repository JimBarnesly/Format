const DAY = 86_400_000;
const DEFAULT_GENRES = ["Rock", "Electronic", "Jazz", "Soul", "Hip-hop", "Folk", "Metal", "Punk", "Pop", "Blues", "Classical"];
const labelKey = (value) => String(value || "").normalize("NFKC").trim().toLocaleLowerCase();
const albumLabel = (value) => String(value || "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const sameRecord = (left, right) => Boolean(left && right && (left.id === right.id
  || (albumLabel(left.artist) === albumLabel(right.artist) && albumLabel(left.title) === albumLabel(right.title))));

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text, action, className = "shop-button", focusKey) {
  const node = element("button", className, text);
  node.type = "button";
  if (focusKey) node.dataset.shopFocusKey = focusKey;
  node.addEventListener("click", action);
  return node;
}

function safeImageUrl(value) {
  if (typeof value !== "string" || !value) return null;
  try {
    const url = new URL(value, location.origin);
    return url.protocol === "https:" || (url.origin === location.origin && url.protocol === location.protocol) ? url.href : null;
  } catch { return null; }
}

function dateLabel(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleDateString(undefined, { day: "numeric", month: "short" }) : "Date unavailable";
}

function sleeve(record, small = false) {
  const node = element("div", `shop-sleeve${small ? " shop-sleeve-small" : ""}`);
  const fallback = element("div", "shop-sleeve-type");
  fallback.append(element("span", "shop-sleeve-artist", record.artist || "Unknown artist"), element("strong", "", record.title || "Untitled record"), element("span", "shop-sleeve-format", "FORMAT / RECORDS"));
  node.append(fallback);
  const url = safeImageUrl(record.cover);
  if (url) {
    const image = document.createElement("img");
    image.alt = "";
    image.loading = "lazy";
    image.decoding = "async";
    image.addEventListener("load", () => node.classList.add("shop-has-art"), { once: true });
    image.addEventListener("error", () => image.remove(), { once: true });
    image.src = url;
    node.append(image);
  }
  return node;
}

export function initRecordStore({ getLibrary, refreshLibrary, playAlbum, openAlbum, showDownloads, showStore }) {
  const root = document.querySelector("#page-store");
  const $ = (selector) => root.querySelector(selector);
  let snapshot = null;
  let selectedGenre = "";
  let loading = null;
  let pollTimer = 0;
  let searchVersion = 0;
  let searchResults = [];
  let refreshPending = false;
  let visitMessage = "";
  let offline = false;
  const pending = new Set();

  const visible = () => root.classList.contains("active-page") && document.visibilityState === "visible";
  const records = () => snapshot?.stock || [];
  const isStocked = (record) => records().some((item) => sameRecord(item, record)) || (!snapshot && record.inStock === true);
  const orderFor = (record) => (snapshot?.orders || []).find((order) => (order.recordId === record.id || sameRecord(order.record, record)) && ["ordered", "ready"].includes(order.status));
  const receiptFor = (record) => (snapshot?.collection || []).find((item) => item.recordId === record.id || sameRecord(item.record, record));
  const libraryAlbum = (record) => (getLibrary()?.albums || []).find((album) => record.localAlbumId === album.id
    || (labelKey(album.artist) === labelKey(record.artist) && labelKey(album.title) === labelKey(record.title)));

  function replaceContents(selector, children) {
    const container = $(selector);
    const active = document.activeElement;
    const focused = container.contains(active) ? active : null;
    const previous = focused ? [...container.querySelectorAll("[data-shop-focus-key]")] : [];
    const index = previous.indexOf(focused);
    container.replaceChildren(...children);
    if (!focused) return;
    // Polls replace the cards; keep the same action focused even if records move.
    const controls = [...container.querySelectorAll("[data-shop-focus-key]")].filter((node) => !node.disabled);
    let target = controls.find((node) => node.dataset.shopFocusKey === focused.dataset.shopFocusKey)
      || controls[Math.min(Math.max(index, 0), controls.length - 1)];
    if (!target) {
      target = container.closest("section")?.querySelector("h2, h3") || container;
      target.tabIndex = -1;
    }
    target.focus({ preventScroll: true });
  }

  function notice(message, error = false) {
    const node = $("#store-notice");
    node.textContent = message;
    node.classList.toggle("shop-notice-error", error);
    node.hidden = !message;
  }

  async function request(path, options = {}) {
    const response = await fetch(path, { cache: "no-store", ...options });
    let result;
    try { result = await response.json(); } catch { throw new Error("The shop could not read the server response. Try again shortly."); }
    if (!response.ok) throw Object.assign(new Error(result.error || "The shop is temporarily unavailable."), { result, status: response.status });
    return result;
  }

  const post = (path, body) => request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) });

  function apply(value) {
    const next = value?.snapshot || value;
    if (!next || !Array.isArray(next.stock)) return;
    snapshot = next;
    if (!visitMessage) {
      const visit = next.visit || {};
      if (Number(visit.soldCount) > 0) visitMessage = `${visit.soldCount} record${visit.soldCount === 1 ? " has" : "s have"} left the shelves since your last visit. Have a look at what came in.`;
      else if (visit.previousVisitAt) visitMessage = "Welcome back. Your familiar crates are right where you left them.";
      else visitMessage = "A small shop with a changing selection. Come back in a few days and see what’s new.";
    }
    render();
    schedulePoll();
  }

  function schedulePoll() {
    clearTimeout(pollTimer);
    if (!visible()) return;
    const status = snapshot?.recommendations?.status;
    const working = refreshPending || ["loading", "refreshing", "pending"].includes(status) || Boolean(snapshot?.loadingGenres?.length);
    const acquiring = (snapshot?.collection || []).some((item) => ["queued", "resolving", "running"].includes(item.acquisition?.status));
    // Slow visits also advance due orders without resetting their arrival dates.
    pollTimer = setTimeout(() => { void refresh(); }, working ? 3000 : acquiring ? 10_000 : 60_000);
  }

  async function refresh() {
    if (loading) return loading;
    loading = request("/api/store")
      .then((value) => { refreshPending = false; if (offline) notice(""); offline = false; apply(value); return snapshot; })
      .catch((error) => {
        offline = true;
        notice(snapshot ? "The shop is offline. These are the last records we saw; reconnect before choosing one." : error.message, true);
        if (!snapshot) {
          $("#store-staff-picks").replaceChildren(empty("The shop is taking a moment", "Your library is still available from the navigation. Retry when the server is ready."));
          $("#store-crate").replaceChildren(empty("Could not open the crates", "Try the shop again in a moment."));
          $("#store-retry").hidden = false;
        }
        schedulePoll();
      }).finally(() => { loading = null; });
    return loading;
  }

  function empty(title, copy) {
    const node = element("div", "shop-empty");
    node.append(element("strong", "", title), element("p", "", copy));
    return node;
  }

  function actionLabel(record) {
    const local = libraryAlbum(record) || record.playable;
    const order = orderFor(record);
    const receipt = receiptFor(record);
    if (local && (isStocked(record) || order?.status === "ready" || receipt)) return "Play album";
    if (["queued", "resolving", "running"].includes(receipt?.acquisition?.status)) return "Preparing audio…";
    if (receipt) return "Add to collection";
    if (order?.status === "ready") return "Collect your order";
    if (order) return `Due ${dateLabel(order.arrivesAt)}`;
    if (isStocked(record)) return "Add to collection";
    return "Place special order";
  }

  async function choose(record) {
    if (pending.has(record.id)) return;
    pending.add(record.id);
    render();
    notice("");
    try {
      const currentOrder = orderFor(record);
      if (currentOrder?.status === "ordered") return;
      if (!isStocked(record) && !receiptFor(record) && currentOrder?.status !== "ready") {
        const result = await post("/api/store/orders", { recordId: record.id });
        apply(result);
        notice(`“${record.title}” is on order. Expected ${dateLabel(result.order?.arrivesAt)}; we’ll keep it behind the counter for you.`);
        return;
      }
      const result = await post("/api/store/collect", { recordId: record.id });
      apply(result);
      const selected = { ...record, ...result.record, localAlbumId: result.localAlbumId || result.record?.localAlbumId || record.localAlbumId };
      let local = libraryAlbum(selected);
      if (!local && (selected.playable || result.localAlbumId) && refreshLibrary) {
        await refreshLibrary();
        local = libraryAlbum(selected);
      }
      if (local) {
        playAlbum(local);
        notice(`Now playing “${local.title}” from your collection.`);
      } else if (result.acquisitionError) {
        notice(result.acquisitionError, true);
      } else if (result.acquisition) {
        notice(`“${record.title}” is in the download queue. It will appear in your collection when its audio is ready.`);
      } else {
        notice(`“${record.title}” is saved at the counter. Add the audio to your library to play it.`);
      }
    } catch (error) {
      if (error.result?.snapshot) apply(error.result);
      notice(error.message, true);
      if ([404, 409].includes(error.status)) await refresh();
    } finally {
      pending.delete(record.id);
      render();
    }
  }

  function recordCard(record, { staff = false, search = false } = {}) {
    const node = element("article", `shop-record${staff ? " shop-staff-record" : ""}`);
    const artwork = sleeve(record);
    const local = libraryAlbum(record);
    if (local) {
      const preview = button("", () => openAlbum(local), "shop-sleeve-button", `preview:${record.id}`);
      preview.setAttribute("aria-label", `View ${record.title} by ${record.artist}`);
      preview.append(artwork);
      node.append(preview);
    } else node.append(artwork);
    const info = element("div", "shop-record-info");
    info.append(element("p", "shop-record-artist", record.artist), element("h3", "", record.title));
    const genre = Array.isArray(record.genres) ? record.genres[0] : "";
    info.append(element("p", "shop-record-meta", [record.year, genre].filter(Boolean).join(" / ") || "Album"));
    if (staff) {
      const note = element("div", "shop-staff-note");
      note.append(element("span", "", "STAFF NOTE"), element("p", "", record.reason || `A new direction to explore${record.basedOn ? `, with a connection to ${record.basedOn}` : " from your collection"}.`));
      info.append(note);
    }
    const order = orderFor(record);
    const badge = (local || record.owned) ? "In your library" : order?.status === "ready" ? "Reserved for you" : order ? "On order" : isStocked(record) ? "On the shelf" : receiptFor(record) ? "Chosen at the counter" : "Special order";
    info.append(element("span", `shop-availability${local ? " shop-owned" : ""}`, badge));
    const action = button(pending.has(record.id) ? "One moment…" : actionLabel(record), () => { void choose(record); }, "shop-button", `choose:${record.id}`);
    action.disabled = pending.has(record.id) || order?.status === "ordered" || ["queued", "resolving", "running"].includes(receiptFor(record)?.acquisition?.status);
    action.setAttribute("aria-label", `${action.textContent}: ${record.title} by ${record.artist}`);
    info.append(action);
    if (search && !local && !isStocked(record) && !order && !receiptFor(record)) info.append(element("small", "shop-order-delay", `Expected in ${snapshot?.settings?.orderMinDays || 2}–${snapshot?.settings?.orderMaxDays || 5} days`));
    node.append(info);
    return node;
  }

  function renderGenres() {
    const supplied = (snapshot?.genres || []).map((genre) => typeof genre === "string" ? { name: genre, count: 0 } : genre);
    const byName = new Map(supplied.map((genre) => [labelKey(genre.name), genre]));
    for (const name of DEFAULT_GENRES) if (!byName.has(labelKey(name))) byName.set(labelKey(name), { name, count: 0 });
    const options = [...byName.values()].filter((genre) => genre.name).sort((a, b) => a.name.localeCompare(b.name));
    if (!selectedGenre) selectedGenre = supplied.find((genre) => genre.count > 0)?.name || snapshot?.profile?.genres?.[0]?.name || options[0]?.name || "Rock";
    if (!byName.has(labelKey(selectedGenre))) options.push({ name: selectedGenre, count: 0 });
    const select = $("#store-genre");
    if ([...select.options].map((option) => option.value).join("\0") !== options.map((option) => option.name).join("\0")) {
      select.replaceChildren(...options.map((genre) => {
        const option = element("option", "", genre.name);
        option.value = genre.name;
        return option;
      }));
    }
    select.value = selectedGenre;
    const popular = (snapshot?.profile?.genres || []).slice(0, 5).map((genre) => genre.name).filter(Boolean);
    const quickGenres = popular.length ? popular : supplied.filter((genre) => genre.count > 0).slice(0, 5).map((genre) => genre.name);
    replaceContents("#store-genre-tabs", quickGenres.map((name) => {
      const node = button(name, () => { void browse(name); }, "shop-genre-tab", `genre:${labelKey(name)}`);
      node.setAttribute("aria-pressed", String(labelKey(selectedGenre) === labelKey(name)));
      return node;
    }));
  }

  function renderOrders() {
    const orders = (snapshot.orders || []).filter((order) => ["ordered", "ready"].includes(order.status));
    $("#store-order-count").textContent = orders.length ? String(orders.length).padStart(2, "0") : "00";
    replaceContents("#store-orders", orders.length ? orders.map((order) => {
      const record = order.record;
      const node = element("article", `shop-order-slip${order.status === "ready" ? " shop-order-ready" : ""}`);
      node.append(sleeve(record, true));
      const details = element("div", "shop-order-details");
      details.append(element("span", "shop-slip-heading", order.status === "ready" ? "READY AT THE COUNTER" : "SPECIAL ORDER"), element("h4", "", record.title), element("p", "", record.artist));
      const days = Math.max(1, Math.ceil((new Date(order.arrivesAt).getTime() - Date.now()) / DAY));
      details.append(element("small", "", order.status === "ready" ? "Reserved for you. It won’t be sold to another customer." : `Expected ${dateLabel(order.arrivesAt)} · ${days} day${days === 1 ? "" : "s"} to go`));
      node.append(details);
      const actions = element("div", "shop-order-actions");
      if (order.status === "ready") {
        const collect = button(pending.has(record.id) ? "Collecting…" : "Collect", () => { void choose(record); }, "shop-button", `collect:${order.id}`);
        collect.disabled = pending.has(record.id);
        actions.append(collect);
      } else {
        const cancel = button(pending.has(order.id) ? "Cancelling…" : "Cancel order", async () => {
          if (pending.has(order.id)) return;
          pending.add(order.id);
          renderOrders();
          try {
            apply(await post(`/api/store/orders/${encodeURIComponent(order.id)}/cancel`));
            notice(`Order for “${record.title}” cancelled.`);
          } catch (error) { notice(error.message, true); }
          finally { pending.delete(order.id); renderOrders(); }
        }, "shop-text-button", `cancel:${order.id}`);
        cancel.disabled = pending.has(order.id);
        actions.append(cancel);
      }
      node.append(actions);
      return node;
    }) : [empty("Nothing on order", "Looking for something specific? Ask at the counter below. Anything off the shelves can be ordered in.")]);
  }

  function renderCollection() {
    const collection = [...(snapshot.collection || [])].reverse().slice(0, 12);
    $("#store-chosen-wrap").hidden = !collection.length;
    replaceContents("#store-chosen", collection.map((item) => {
      const record = item.record;
      const local = libraryAlbum(record) || record.playable;
      const row = element("article", "shop-chosen-record");
      row.append(sleeve(record, true));
      const text = element("div", "shop-chosen-text");
      const acquiring = ["queued", "resolving", "running"].includes(item.acquisition?.status);
      const status = local ? "Ready in your library" : acquiring ? "Preparing your audio" : item.acquisition?.status === "failed" ? "Couldn’t add the audio · try again" : "Audio not yet in your library";
      text.append(element("strong", "", record.title), element("span", "", record.artist), element("small", "", status));
      row.append(text);
      const action = button(local ? "Play" : acquiring ? "Queued" : "Add / retry", () => { void choose(record); }, "shop-text-button", `choose:${record.id}`);
      action.disabled = pending.has(record.id) || acquiring;
      row.append(action);
      return row;
    }));
  }

  function renderSearch() {
    replaceContents("#store-search-results", searchResults.map((record) => recordCard(record, { search: true })));
  }

  function render() {
    if (!snapshot) return;
    $("#store-retry").hidden = true;
    $("#store-visit-note").textContent = visitMessage;
    $("#store-stock-count").textContent = String(records().length).padStart(2, "0");
    $("#store-library-profile").textContent = snapshot.profile?.albumCount
      ? `Inspired by ${snapshot.profile.albumCount} album${snapshot.profile.albumCount === 1 ? "" : "s"} and ${snapshot.profile.artistCount || 0} artist${snapshot.profile.artistCount === 1 ? "" : "s"} in your library.`
      : "Your record collection gives the staff a starting point.";
    const recommendation = snapshot.recommendations || {};
    const working = refreshPending || ["loading", "refreshing", "pending"].includes(recommendation.status);
    $("#store-refresh").disabled = working;
    $("#store-refresh").textContent = working ? "Staff are listening…" : "Ask the staff";
    $("#store-provider-note").textContent = recommendation.message || (working ? "Matching your collection with new records…" : "Discoveries based on your library, with ListenBrainz and MusicBrainz.");
    const staff = (snapshot.staffPicks || []).filter((record) => isStocked(record));
    replaceContents("#store-staff-picks", staff.length ? staff.map((record) => recordCard(record, { staff: true })) : [empty(working ? "The staff are listening to your collection" : "Your next favourite is out there", working ? "We’re checking similar artists and choosing a few albums for the shelf. You can browse while we work." : snapshot.profile?.albumCount ? "Ask the staff to match artists in your library with records you haven’t collected yet." : "Add albums to your local library, then ask the staff for recommendations. You can browse genres in the meantime.")]);
    renderGenres();
    const crate = records().filter((record) => (record.genres || []).some((genre) => labelKey(genre) === labelKey(selectedGenre)));
    const filling = (snapshot.loadingGenres || []).some((genre) => labelKey(genre) === labelKey(selectedGenre));
    const genreError = Object.entries(snapshot.genreErrors || {}).find(([genre]) => labelKey(genre) === labelKey(selectedGenre))?.[1];
    $("#store-browse-status").textContent = genreError || (filling ? "The staff are checking new stock for this crate. It will appear here shortly." : "");
    $("#store-crate-name").textContent = selectedGenre;
    $("#store-crate-count").textContent = `${crate.length} record${crate.length === 1 ? "" : "s"} in this crate`;
    const vacant = empty("A little space in this crate", filling ? "We’re checking the catalogue for new stock. The crate will update when it arrives." : "Choose a genre to check for stock. If you have a particular album in mind, ask at the counter.");
    if (!filling) vacant.append(button("Check for records", () => { void browse(selectedGenre); }, "shop-text-button shop-empty-action", `browse:${labelKey(selectedGenre)}`));
    replaceContents("#store-crate", crate.length ? crate.map((record) => recordCard(record)) : [vacant]);
    renderOrders();
    renderCollection();
    renderSearch();
  }

  async function browse(genre) {
    selectedGenre = genre;
    render();
    const key = `genre:${labelKey(genre)}`;
    if (pending.has(key)) return;
    pending.add(key);
    $("#store-browse-status").textContent = `Checking the ${genre} crate…`;
    try {
      const result = await post("/api/store/browse", { genre });
      refreshPending = Boolean(result.refreshing);
      apply(result);
    } catch (error) {
      $("#store-browse-status").textContent = error.message;
    } finally { pending.delete(key); }
  }

  async function search(query, { focus = false } = {}) {
    if (showStore && !root.classList.contains("active-page")) showStore();
    const input = $("#store-order-query");
    input.value = String(query || "").slice(0, 200);
    $("#store-counter").scrollIntoView({ behavior: "smooth", block: "start" });
    if (focus) input.focus({ preventScroll: true });
    const value = input.value.trim();
    const version = ++searchVersion;
    searchResults = [];
    renderSearch();
    if (value.length < 2) {
      $("#store-order-submit").disabled = false;
      $("#store-search-status").textContent = "Enter an artist or album name (at least two characters).";
      return;
    }
    $("#store-search-status").textContent = "Checking the catalogue…";
    $("#store-order-submit").disabled = true;
    try {
      const result = await request(`/api/store/search?q=${encodeURIComponent(value)}`);
      if (version !== searchVersion) return;
      if (result.snapshot) apply(result);
      searchResults = result.records || [];
      renderSearch();
      $("#store-search-status").textContent = searchResults.length ? `${searchResults.length} matching record${searchResults.length === 1 ? "" : "s"}. Stocked albums are available now; the rest can be ordered.` : "No matching albums found. Try an artist name or a shorter album title.";
    } catch (error) {
      if (version === searchVersion) $("#store-search-status").textContent = error.message;
    } finally {
      if (version === searchVersion) $("#store-order-submit").disabled = false;
    }
  }

  $("#store-genre").addEventListener("change", (event) => { void browse(event.target.value); });
  $("#store-order-form").addEventListener("submit", (event) => { event.preventDefault(); void search($("#store-order-query").value); });
  $("#store-retry").addEventListener("click", () => { void refresh(); });
  $("#store-refresh").addEventListener("click", async () => {
    if (refreshPending) return;
    refreshPending = true;
    render();
    try { apply(await post("/api/store/refresh")); }
    catch (error) { refreshPending = false; notice(error.message, true); render(); }
  });
  $("#store-view-downloads").addEventListener("click", showDownloads);
  root.querySelectorAll("[data-shop-scroll]").forEach((node) => node.addEventListener("click", () => {
    const section = $(node.dataset.shopScroll);
    if (!section) return;
    section.scrollIntoView({ behavior: "smooth", block: "start" });
    section.tabIndex = -1;
    section.focus({ preventScroll: true });
  }));
  document.addEventListener("visibilitychange", () => { if (visible()) void refresh(); else clearTimeout(pollTimer); });
  window.addEventListener("online", () => { if (visible()) { notice(""); void refresh(); } });

  return {
    async enter() {
      clearTimeout(pollTimer);
      if (!visible()) return;
      await refresh();
    },
    leave() { clearTimeout(pollTimer); },
    search,
    refresh,
  };
}

const HISTORY_KEY = "listeningHistoryV1";
const SCHEMA_VERSION = 1;
const MAX_SESSION_MARKERS = 2000;

function emptyState(now = Date.now()) {
  return {
    version: SCHEMA_VERSION,
    enabled: true,
    recordingSince: now,
    tracks: {},
    days: {},
    sessions: {},
  };
}

function finiteNonNegative(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

function normalizeDurationSeconds(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    const parts = /^(\d{1,3}):(\d{2})(?::(\d{2}))?$/.exec(trimmed);
    if (parts) {
      return parts[3] !== undefined
        ? Number(parts[1]) * 3600 + Number(parts[2]) * 60 + Number(parts[3])
        : Number(parts[1]) * 60 + Number(parts[2]);
    }
  }
  let seconds = finiteNonNegative(value);
  // Some upstream providers report track duration in milliseconds (e.g. 225000).
  if (seconds > 86400) {
    seconds /= 1000;
  }
  return seconds;
}

function inferSourceFromTrackId(trackId) {
  const id = String(trackId || "");
  if (id.startsWith("bitrack_")) return "bilibili";
  if (id.startsWith("netrack_")) return "netease";
  if (id.startsWith("qqtrack_")) return "qq";
  if (id.startsWith("kgtrack_")) return "kugou";
  if (id.startsWith("kwtrack_")) return "kuwo";
  if (id.startsWith("mgtrack_")) return "migu";
  if (id.startsWith("local.track.")) return "local";
  if (id.startsWith("thtrack_")) return "taihe";
  return "";
}

function resolveTrackSource(rawSource, trackId) {
  const explicit = safeKey(rawSource, 40).toLowerCase();
  if (explicit && explicit !== "unknown") return explicit;
  return inferSourceFromTrackId(trackId) || "unknown";
}

function mergeTrackRecords(target, legacy) {
  if (!legacy || typeof legacy !== "object") return target;
  target.title = target.title || legacy.title || "";
  target.artist = target.artist || legacy.artist || "";
  target.album = target.album || legacy.album || "";
  target.imgUrl = target.imgUrl || legacy.imgUrl || "";
  target.duration =
    normalizeDurationSeconds(target.duration) ||
    normalizeDurationSeconds(legacy.duration);
  target.lastPlayedAt = Math.max(
    finiteNonNegative(target.lastPlayedAt),
    finiteNonNegative(legacy.lastPlayedAt)
  );
  target.totalPlayedSeconds =
    finiteNonNegative(target.totalPlayedSeconds) +
    finiteNonNegative(legacy.totalPlayedSeconds);
  target.playCount =
    finiteNonNegative(target.playCount) + finiteNonNegative(legacy.playCount);
  const legacyYears = legacy.years && typeof legacy.years === "object" ? legacy.years : {};
  Object.entries(legacyYears).forEach(([yearKey, stats]) => {
    if (!stats || typeof stats !== "object") return;
    const current = target.years[yearKey] || { playedSeconds: 0, playCount: 0 };
    current.playedSeconds += finiteNonNegative(stats.playedSeconds);
    current.playCount += finiteNonNegative(stats.playCount);
    target.years[yearKey] = current;
  });
  return target;
}

function safeText(value, maxLength = 500) {
  return typeof value === "string" ? value.slice(0, maxLength) : "";
}

function safeKey(value, maxLength = 300) {
  const text = safeText(value, maxLength).trim();
  if (!text || ["__proto__", "constructor", "prototype"].includes(text)) {
    return "";
  }
  return text;
}

function localParts(timestamp) {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return null;
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return {
    year: String(year),
    month: `${year}-${month}`,
    day: `${year}-${month}-${day}`,
    hour: date.getHours(),
  };
}

function normalizeState(input, now) {
  if (!input || input.version !== SCHEMA_VERSION) return emptyState(now);
  return {
    version: SCHEMA_VERSION,
    enabled: input.enabled !== false,
    recordingSince:
      Number.isFinite(input.recordingSince) && input.recordingSince > 0
        ? input.recordingSince
        : now,
    tracks: input.tracks && typeof input.tracks === "object" ? input.tracks : {},
    days: input.days && typeof input.days === "object" ? input.days : {},
    sessions:
      input.sessions && typeof input.sessions === "object" ? input.sessions : {},
  };
}

function qualificationThreshold(duration) {
  const seconds = normalizeDurationSeconds(duration);
  // Missing/unknown duration (0) must not permanently block play counting.
  // Known short clips (<= 30s) remain ineligible.
  if (seconds <= 0) return 45;
  if (seconds <= 30) return Infinity;
  return Math.min(seconds / 2, 240);
}

class ListeningHistoryStore {
  constructor({ store, now = () => Date.now() } = {}) {
    if (!store || typeof store.get !== "function" || typeof store.set !== "function") {
      throw new TypeError("A get/set store is required");
    }
    this.store = store;
    this.now = now;
  }

  read() {
    return normalizeState(this.store.get(HISTORY_KEY), this.now());
  }

  write(state) {
    this.store.set(HISTORY_KEY, state);
  }

  status() {
    const state = this.read();
    return {
      ok: true,
      supported: true,
      enabled: state.enabled,
      recordingSince: state.recordingSince,
    };
  }

  setEnabled(enabled) {
    const state = this.read();
    state.enabled = enabled !== false;
    this.write(state);
    return this.status();
  }

  ingest(payload = {}) {
    const state = this.read();
    if (!state.enabled) return { ok: true, status: "disabled" };
    const sessionId = safeKey(payload.sessionId, 160);
    const trackId = safeKey(payload.track && payload.track.id, 200);
    const source = resolveTrackSource(
      (payload.track && (payload.track.source || payload.track.platform)) || "",
      trackId
    );
    const cumulative = finiteNonNegative(payload.cumulativePlayedSeconds);
    const timestamp = Number(payload.occurredAt) || this.now();
    const parts = localParts(timestamp);
    if (!sessionId || !trackId || !parts) {
      return { ok: false, status: "invalid-payload" };
    }

    const key = `${source}:${trackId}`;
    const legacyUnknownKey = source !== "unknown" ? `unknown:${trackId}` : "";
    const existingRecord =
      state.tracks[key] ||
      (legacyUnknownKey ? state.tracks[legacyUnknownKey] : null);
    const marker = state.sessions[sessionId] || {
      cumulativePlayedSeconds: 0,
      qualified: false,
      updatedAt: timestamp,
    };
    const delta = Math.max(0, cumulative - finiteNonNegative(marker.cumulativePlayedSeconds));
    const duration =
      normalizeDurationSeconds(
        payload.duration || (payload.track && payload.track.duration)
      ) || normalizeDurationSeconds(existingRecord && existingRecord.duration);
    const becomesQualified =
      !marker.qualified && cumulative >= qualificationThreshold(duration);
    if (delta <= 0 && !becomesQualified) {
      return { ok: true, status: "duplicate", qualified: marker.qualified };
    }

    const previous = state.tracks[key] || {
      id: trackId,
      source,
      title: "",
      artist: "",
      album: "",
      imgUrl: "",
      totalPlayedSeconds: 0,
      playCount: 0,
      years: {},
    };
    if (legacyUnknownKey && state.tracks[legacyUnknownKey]) {
      mergeTrackRecords(previous, state.tracks[legacyUnknownKey]);
      delete state.tracks[legacyUnknownKey];
    }
    const snapshot = payload.track || {};
    Object.assign(previous, {
      title: safeText(snapshot.title) || previous.title,
      artist: safeText(snapshot.artist) || previous.artist,
      album: safeText(snapshot.album) || previous.album,
      imgUrl: safeText(snapshot.img_url || snapshot.imgUrl, 2000) || previous.imgUrl,
      duration: duration || previous.duration || 0,
      lastPlayedAt: timestamp,
      totalPlayedSeconds: finiteNonNegative(previous.totalPlayedSeconds) + delta,
      playCount: finiteNonNegative(previous.playCount) + (becomesQualified ? 1 : 0),
    });
    const yearStats = previous.years[parts.year] || {
      playedSeconds: 0,
      playCount: 0,
    };
    yearStats.playedSeconds += delta;
    if (becomesQualified) yearStats.playCount += 1;
    previous.years[parts.year] = yearStats;
    state.tracks[key] = previous;

    const day = state.days[parts.day] || {
      playedSeconds: 0,
      playCount: 0,
      hours: {},
    };
    day.playedSeconds += delta;
    if (becomesQualified) day.playCount += 1;
    day.hours[String(parts.hour)] =
      finiteNonNegative(day.hours[String(parts.hour)]) + delta;
    state.days[parts.day] = day;

    state.sessions[sessionId] = {
      cumulativePlayedSeconds: Math.max(
        cumulative,
        finiteNonNegative(marker.cumulativePlayedSeconds)
      ),
      qualified: marker.qualified || becomesQualified,
      updatedAt: timestamp,
    };
    const sessionIds = Object.keys(state.sessions);
    if (sessionIds.length > MAX_SESSION_MARKERS) {
      sessionIds
        .sort(
          (left, right) =>
            finiteNonNegative(state.sessions[left].updatedAt) -
            finiteNonNegative(state.sessions[right].updatedAt)
        )
        .slice(0, sessionIds.length - MAX_SESSION_MARKERS)
        .forEach((id) => delete state.sessions[id]);
    }
    this.write(state);
    return {
      ok: true,
      status: "recorded",
      deltaPlayedSeconds: delta,
      qualified: marker.qualified || becomesQualified,
    };
  }

  annualSummary(yearInput) {
    const state = this.read();
    const year = String(Number(yearInput) || new Date(this.now()).getFullYear());
    const coalesced = Object.create(null);
    Object.values(state.tracks).forEach((track) => {
      if (!track || !track.id) return;
      const canonicalSource = resolveTrackSource(track.source, track.id);
      const canonicalKey = `${canonicalSource}:${track.id}`;
      const playedSeconds = finiteNonNegative(
        track.years && track.years[year] && track.years[year].playedSeconds
      );
      const playCount = finiteNonNegative(
        track.years && track.years[year] && track.years[year].playCount
      );
      if (playedSeconds <= 0 && playCount <= 0) return;
      const existing = coalesced[canonicalKey] || {
        id: track.id,
        source: canonicalSource,
        title: "",
        artist: "",
        album: "",
        imgUrl: "",
        duration: 0,
        playedSeconds: 0,
        playCount: 0,
      };
      existing.title = existing.title || track.title || "";
      existing.artist = existing.artist || track.artist || "";
      existing.album = existing.album || track.album || "";
      existing.imgUrl = existing.imgUrl || track.imgUrl || "";
      existing.duration =
        normalizeDurationSeconds(existing.duration) ||
        normalizeDurationSeconds(track.duration);
      existing.playedSeconds += playedSeconds;
      existing.playCount += playCount;
      coalesced[canonicalKey] = existing;
    });
    const tracks = Object.values(coalesced)
      .sort(
        (left, right) =>
          right.playCount - left.playCount ||
          right.playedSeconds - left.playedSeconds ||
          left.title.localeCompare(right.title)
      );
    const artistMap = Object.create(null);
    tracks.forEach((track) => {
      const artist = track.artist || "Unknown artist";
      const item = artistMap[artist] || {
        artist,
        playedSeconds: 0,
        playCount: 0,
        trackIds: new Set(),
      };
      item.playedSeconds += track.playedSeconds;
      item.playCount += track.playCount;
      item.trackIds.add(`${track.source}:${track.id}`);
      artistMap[artist] = item;
    });
    const days = Object.keys(state.days)
      .filter((day) => day.startsWith(`${year}-`))
      .sort()
      .map((date) => ({ date, ...state.days[date] }));
    const months = Array.from({ length: 12 }, (_, index) => ({
      month: `${year}-${String(index + 1).padStart(2, "0")}`,
      playedSeconds: 0,
      playCount: 0,
    }));
    const hours = Array.from({ length: 24 }, () => 0);
    days.forEach((day) => {
      const month = Number(day.date.slice(5, 7)) - 1;
      if (months[month]) {
        months[month].playedSeconds += finiteNonNegative(day.playedSeconds);
        months[month].playCount += finiteNonNegative(day.playCount);
      }
      Object.keys(day.hours || {}).forEach((hour) => {
        if (hours[Number(hour)] !== undefined) {
          hours[Number(hour)] += finiteNonNegative(day.hours[hour]);
        }
      });
    });
    const totalPlayedSeconds = tracks.reduce(
      (sum, track) => sum + track.playedSeconds,
      0
    );
    const playCount = tracks.reduce((sum, track) => sum + track.playCount, 0);
    const mostActiveDay = days.reduce(
      (best, day) => (!best || day.playedSeconds > best.playedSeconds ? day : best),
      null
    );
    let mostActiveHour = null;
    hours.forEach((playedSeconds, hour) => {
      if (playedSeconds > 0 && (!mostActiveHour || playedSeconds > mostActiveHour.playedSeconds)) {
        mostActiveHour = { hour, playedSeconds };
      }
    });
    const tracksByDuration = [...tracks].sort(
      (left, right) =>
        right.playedSeconds - left.playedSeconds ||
        right.playCount - left.playCount ||
        left.title.localeCompare(right.title)
    );
    const artistList = Object.values(artistMap).map((artist) => ({
      ...artist,
      uniqueTracks: artist.trackIds.size,
      trackIds: undefined,
    }));
    const topArtists = [...artistList]
      .sort(
        (left, right) =>
          right.playCount - left.playCount || right.playedSeconds - left.playedSeconds
      )
      .slice(0, 30);
    const topArtistsByDuration = [...artistList]
      .sort(
        (left, right) =>
          right.playedSeconds - left.playedSeconds || right.playCount - left.playCount
      )
      .slice(0, 30);
    return {
      ok: true,
      year: Number(year),
      enabled: state.enabled,
      recordingSince: state.recordingSince,
      totalPlayedSeconds,
      playCount,
      uniqueTracks: tracks.length,
      uniqueArtists: Object.keys(artistMap).length,
      topTracks: tracks.slice(0, 50),
      topTracksByDuration: tracksByDuration.slice(0, 50),
      topArtists,
      topArtistsByDuration,
      months,
      hours,
      mostActiveDay,
      mostActiveHour,
    };
  }

  export() {
    return { ok: true, exportedAt: this.now(), data: this.read() };
  }

  clear() {
    const current = this.read();
    const next = emptyState(this.now());
    next.enabled = current.enabled;
    this.write(next);
    return { ok: true, recordingSince: next.recordingSince };
  }
}

module.exports = {
  HISTORY_KEY,
  ListeningHistoryStore,
  qualificationThreshold,
};

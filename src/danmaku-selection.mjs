/** Serialized into the browser along with each site's reader. */
export function selectDanmaku(lines) {
  const unique = [...new Map(lines.map(line => [line.id, line])).values()];
  const likesKnown = unique.filter(line => Number.isSafeInteger(line.likes) && line.likes >= 0).length;
  const rank = (a, b) => (b.likes ?? -1) - (a.likes ?? -1) || a.time - b.time;
  const texts = new Map();

  for (const line of unique.sort(rank)) {
    const key = line.text.normalize('NFC').trim().replace(/\s+/g, ' ');
    if (!texts.has(key)) texts.set(key, line);
  }

  const ranked = [...texts.values()];
  const limit = 6;
  let comments = ranked;
  if (ranked.length > limit) {
    const chronological = [...ranked].sort((a, b) => a.time - b.time);
    if (!likesKnown) {
      comments = Array.from({ length: limit }, (_, index) => chronological[Math.round(index * (ranked.length - 1) / (limit - 1))]);
    } else {
      const first = chronological[0].time, span = chronological.at(-1).time - first;
      const periods = new Map();
      // Reserve a representative from each part of the scene, then fill by likes.
      for (const line of ranked) {
        const period = span > 0 ? Math.min(2, Math.floor((line.time - first) / span * 3)) : 0;
        if (!periods.has(period)) periods.set(period, line);
      }
      const representatives = new Set(periods.values());
      comments = [...representatives, ...ranked.filter(line => !representatives.has(line))].slice(0, limit);
    }
  }

  return {
    totalInRange: unique.length,
    uniqueTextInRange: texts.size,
    comments: comments.sort((a, b) => a.time - b.time),
    truncated: texts.size > comments.length,
    ...(unique.length > 0 && { likesStatus: !likesKnown ? 'unavailable' : likesKnown === unique.length ? 'available' : 'partial' }),
  };
}

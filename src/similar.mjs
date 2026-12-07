/** Edit distance where swapping two neighbouring characters counts as one change. */
export function editDistance(a, b) {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const d = Array.from({ length: rows }, (_, i) => Array.from({ length: cols }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));

  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);

      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }

  return d[a.length][b.length];
}

/**
 * The known name that `name` most likely misspells, or undefined. Short names
 * (under five characters) must be one change away; longer ones may be two.
 */
export function likelyTypoOf(name, known) {
  let best;

  for (const candidate of known) {
    if (candidate === name) {
      return undefined;
    }

    const allowed = Math.min(name.length, candidate.length) >= 5 ? 2 : 1;
    const distance = editDistance(name, candidate);

    if (distance <= allowed && (!best || distance < best.distance)) {
      best = { candidate, distance };
    }
  }

  return best?.candidate;
}

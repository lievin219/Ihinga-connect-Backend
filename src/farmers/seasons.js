// Rwanda's agricultural seasons, as used for grouping a farmer's history:
//   Season A: September to February, Season B: March to June, Season C: July to August.
// A season is labelled with the year it starts, for example "2026A" runs from September 2026
// to February 2027. Confirm this labelling with the Ministry's convention before showing it to farmers.

export function seasonOf(dateLike) {
  const value = typeof dateLike === "string" ? dateLike.slice(0, 10) : new Date(dateLike).toISOString().slice(0, 10);
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  if (month >= 9) {
    return `${year}A`;
  }
  if (month <= 2) {
    return `${year - 1}A`;
  }
  if (month <= 6) {
    return `${year}B`;
  }

  return `${year}C`;
}

export function seasonRange(label) {
  const match = /^(\d{4})([ABC])$/.exec(label);
  if (!match) {
    return null;
  }

  const year = Number(match[1]);
  if (match[2] === "A") {
    const end = new Date(Date.UTC(year + 1, 2, 0)).toISOString().slice(0, 10);
    return { from: `${year}-09-01`, to: end };
  }
  if (match[2] === "B") {
    return { from: `${year}-03-01`, to: `${year}-06-30` };
  }

  return { from: `${year}-07-01`, to: `${year}-08-31` };
}

// Within a label year the seasons run B (Mar-Jun), C (Jul-Aug), then A (from September).
const ORDER = { B: 0, C: 1, A: 2 };

export function compareSeasons(a, b) {
  return Number(a.slice(0, 4)) - Number(b.slice(0, 4)) || ORDER[a[4]] - ORDER[b[4]];
}

export function previousSeason(label) {
  const year = Number(label.slice(0, 4));
  return { A: `${year}C`, B: `${year - 1}A`, C: `${year}B` }[label[4]];
}

/**
 * Return the Levenshtein distance when it is within the supplied bound.
 * The early exits keep typo-tolerant matching cheap across candidate lists.
 */
export function boundedLevenshteinDistance(left: string, right: string, maxDistance: number): number | null {
  if (left === right) {
    return 0;
  }
  if (!left || !right || Math.abs(left.length - right.length) > maxDistance) {
    return null;
  }

  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  const current = Array.from({ length: right.length + 1 }, () => 0);

  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    current[0] = leftIndex;
    let rowMinimum = current[0];
    const leftCharacter = left.charCodeAt(leftIndex - 1);

    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      const cost = leftCharacter === right.charCodeAt(rightIndex - 1) ? 0 : 1;
      current[rightIndex] = Math.min(
        previous[rightIndex] + 1,
        current[rightIndex - 1] + 1,
        previous[rightIndex - 1] + cost,
      );
      rowMinimum = Math.min(rowMinimum, current[rightIndex]);
    }

    if (rowMinimum > maxDistance) {
      return null;
    }
    for (let rightIndex = 0; rightIndex <= right.length; rightIndex += 1) {
      previous[rightIndex] = current[rightIndex]!;
    }
  }

  const distance = previous[right.length];
  return distance <= maxDistance ? distance : null;
}

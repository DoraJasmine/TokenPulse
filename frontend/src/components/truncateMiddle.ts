/**
 * Middle-truncates identifiers that share a common prefix (file paths, URLs, endpoints, account IDs)
 * so the distinguishing suffix stays visible. Cuts on Unicode code points, never half a surrogate pair.
 */
export function middleTruncateText(value: string, maxChars: number): { display: string; truncated: boolean } {
  const chars = Array.from(value);
  if (maxChars < 5 || chars.length <= maxChars) {
    return { display: value, truncated: false };
  }
  const budget = maxChars - 1;
  const head = Math.floor(budget * 0.45);
  const tail = budget - head;
  return {
    display: `${chars.slice(0, head).join("")}…${chars.slice(chars.length - tail).join("")}`,
    truncated: true,
  };
}

const exactTokenFormatter = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 0 });

/** A token count with its thousands separated: 191,000. */
export function formatExactTokens(value: number): string {
  return exactTokenFormatter.format(value);
}

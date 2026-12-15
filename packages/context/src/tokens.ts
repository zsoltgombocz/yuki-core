/** Estimates token counts; a real tokenizer can be plugged in per model. */
export interface TokenEstimator {
  estimate(text: string): number;
}

/** `ceil(utf8_length / 3.6)` plus a 10% safety margin. */
export function estimateTokens(text: string): number {
  if (text === '') return 0;
  return Math.ceil((Buffer.byteLength(text, 'utf8') / 3.6) * 1.1);
}

/** The default {@link TokenEstimator}. */
export const defaultEstimator: TokenEstimator = { estimate: estimateTokens };

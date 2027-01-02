// How strong a session's resident looks, from the tokens its conversation has used.
const firstTokens = 300_000;
const mostTokens = 30_000_000;
export const strengthSteps = 8;

// 0 below the first tokens and for an unknown number, then one step at a time with the logarithm.
export function strengthFor(tokens: number | undefined) {
  if (!(tokens! >= firstTokens)) return 0;
  const share = Math.log(tokens! / firstTokens) / Math.log(mostTokens / firstTokens);
  return Math.min(strengthSteps, 1 + Math.floor((strengthSteps - 1) * share + 1e-9));
}

// How much of the most muscle a step shows. The first one is already to be seen.
export const muscle = (strength: number) => strength ? 0.2 + 0.8 * (strength - 1) / (strengthSteps - 1) : 0;

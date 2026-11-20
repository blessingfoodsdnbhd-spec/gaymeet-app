import { useWindowDimensions } from 'react-native';

/**
 * Widest a chat bubble may get, in points.
 *
 * Bubbles are sized as a fraction of the window, which reads fine on a phone
 * but not on a folding iPhone: unfolded, 92% of the inner display is ~576pt,
 * and a single line of text running that far is genuinely hard to read — the
 * eye loses the line on the way back. 520pt keeps a comfortable measure
 * (roughly 65-75 characters at our body size).
 *
 * This only ever bites on a wide window: 92% of a 393pt phone is 362pt, well
 * under the cap, so every existing device renders exactly as before.
 */
const BUBBLE_MAX_WIDTH = 520;

/**
 * Chat-bubble max width: the usual percentage of the window, clamped so it
 * stays readable when the window is wide.
 *
 *   const bubbleMax = useBubbleMaxWidth(0.92);
 *   <View style={{ maxWidth: bubbleMax }} />
 */
export function useBubbleMaxWidth(fraction: number): number {
  const { width } = useWindowDimensions();
  return Math.min(width * fraction, BUBBLE_MAX_WIDTH);
}

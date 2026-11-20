/**
 * Open a modal/sheet/overlay on the NEXT stable frame instead of synchronously
 * inside an onPress/gesture callback. On Android, presenting a Modal/sheet while
 * a touch is still being processed (or a nav transition / inset animation is
 * mid-flight) makes it jump/"fly" before settling. Deferring until interactions
 * finish + one rAF lets the current frame complete first.
 *
 *   onPress={() => deferOpen(() => setSheetOpen(true))}
 */
export function deferOpen(fn: () => void) {
  // RN 0.88 removed InteractionManager. A double rAF is the equivalent here:
  // the first callback runs after the current frame commits, the second after
  // the following paint — which is the "let the current frame finish" guarantee
  // this helper existed for. requestIdleCallback would also work but can be
  // deferred indefinitely, and a sheet that opens late reads as a dropped tap.
  requestAnimationFrame(() => requestAnimationFrame(fn));
}

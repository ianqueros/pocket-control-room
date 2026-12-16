import { useEffect, useState } from "react";

const revealDistance = 24;
const refreshDistance = 76;
type Gesture = "pull" | "release" | null;

/** A pull starts only when nothing under the finger, up to the page, is scrolled away from its top. */
function scrolledAway(target: EventTarget | null) {
  for (let node = target; node instanceof Element; node = node.parentElement) {
    if (node.scrollTop > 0) return true;
  }
  return false;
}

export function usePullRefresh(onRefresh: () => void) {
  const [gesture, setGesture] = useState<Gesture>(null);

  useEffect(() => {
    let start: Touch | undefined;
    let origin: EventTarget | null = null;
    let ready = false;

    function reset() {
      start = undefined;
      origin = null;
      ready = false;
      setGesture(null);
    }

    function begin(event: TouchEvent) {
      reset();
      if (window.scrollY > 0 || scrolledAway(event.target) || event.touches.length !== 1) return;
      start = event.touches[0];
      origin = event.target;
    }

    function move(event: TouchEvent) {
      const touch = event.touches[0];
      if (!start || !touch) return;
      const distance = touch.clientY - start.clientY;
      const sideways = Math.abs(touch.clientX - start.clientX);
      if (
        window.scrollY > 0 ||
        scrolledAway(origin) ||
        distance < -10 ||
        (sideways > 16 && sideways > distance)
      ) {
        reset();
        return;
      }
      ready = distance >= refreshDistance;
      setGesture(ready ? "release" : distance >= revealDistance ? "pull" : null);
    }

    function end() {
      if (ready) onRefresh();
      reset();
    }

    const options = { passive: true } as const;
    window.addEventListener("touchstart", begin, options);
    window.addEventListener("touchmove", move, options);
    window.addEventListener("touchend", end, options);
    window.addEventListener("touchcancel", reset, options);
    return () => {
      window.removeEventListener("touchstart", begin);
      window.removeEventListener("touchmove", move);
      window.removeEventListener("touchend", end);
      window.removeEventListener("touchcancel", reset);
    };
  }, [onRefresh]);

  return gesture;
}

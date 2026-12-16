import type { Page } from "@playwright/test";

/** Drags down from the top of the page, as a finger does on a phone. */
export async function pullToRefresh(page: Page) {
  await page.evaluate(() => {
    function touch(type: string, clientY: number | null) {
      const event = new Event(type, { bubbles: true });
      const touches = clientY === null ? [] : [{ clientX: 20, clientY }];
      Object.defineProperty(event, "touches", { value: touches });
      window.dispatchEvent(event);
    }
    window.scrollTo(0, 0);
    touch("touchstart", 40);
    touch("touchmove", 140);
    touch("touchend", null);
  });
}

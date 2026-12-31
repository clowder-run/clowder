import { expect, test } from "vite-plus/test";
import { createLogFollower } from "../../apps/web/src/lib/resources/log-follow";

const at = (scrollTop: number, scrollHeight: number) => ({
    scrollTop,
    scrollHeight,
    clientHeight: 400,
});

test("only the reader scrolling up stops following", () => {
    const follows = createLogFollower();

    expect(follows(at(600, 1000), true)).toBe(true);
    // New rows turn out taller than estimated, then the view catches up.
    expect(follows(at(500, 1400), true)).toBe(true);
    expect(follows(at(800, 1400), true)).toBe(true);
    expect(follows(at(1000, 1400), true)).toBe(true);
    // The reader scrolls up, part of the way back down, then to the end.
    expect(follows(at(700, 1400), true)).toBe(false);
    expect(follows(at(800, 1400), false)).toBe(false);
    expect(follows(at(1000, 1400), false)).toBe(true);
});

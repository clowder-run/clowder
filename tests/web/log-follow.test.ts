import { expect, test } from "vite-plus/test";
import { createLogFollower } from "../../apps/web/src/lib/resources/log-follow";

const at = (scrollTop: number, scrollHeight: number) => ({
    scrollTop,
    scrollHeight,
    clientHeight: 400,
});

test("the reader scrolling up stops following until they reach the end", () => {
    const { follows } = createLogFollower();

    expect(follows(at(600, 1000), true)).toBe(true);
    expect(follows(at(500, 1000), true)).toBe(false);
    expect(follows(at(550, 1000), false)).toBe(false);
    expect(follows(at(600, 1000), false)).toBe(true);
});

test("rows turning out taller than estimated keep following", () => {
    const { follows } = createLogFollower();

    expect(follows(at(600, 1000), true)).toBe(true);
    expect(follows(at(600, 1400), true)).toBe(true);
    expect(follows(at(800, 1400), true)).toBe(true);
});

test.each([
    ["grew", 1400],
    ["shrank", 900],
])("one scroll up counts even if the content %s since the last one", (_, height) => {
    const { follows } = createLogFollower();

    expect(follows(at(600, 1000), true)).toBe(true);
    expect(follows(at(300, height), true)).toBe(false);
});

import { ORPCError } from "@orpc/client";
import { call, os } from "@orpc/server";
import * as v from "valibot";
import { expect, it } from "vite-plus/test";

import { explainInvalidInput } from "../../apps/web/src/lib/api/errors";

const save = os
    .input(
        v.object({
            name: v.pipe(v.string(), v.maxLength(4)),
            url: v.pipe(v.string(), v.url("Enter a full URL.")),
        }),
    )
    .handler(() => null);

it("says why an input was rejected instead of that it was", async () => {
    const error = await call(save, { name: "too long", url: "nope" }).catch(explainInvalidInput);

    expect(error).toMatchObject({
        code: "BAD_REQUEST",
        message: "name: Invalid length: Expected <=4 but received 8. Enter a full URL.",
    });
});

it("leaves every other error alone", () => {
    const refused = new ORPCError("BAD_REQUEST", { message: "This resource has no Git source." });

    expect(explainInvalidInput(refused)).toBe(refused);
});
